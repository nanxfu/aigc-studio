/**
 * 原生 WebGPU 3D Gaussian Splatting 计算+渲染管线（主推方案）。
 *
 * 架构特点：
 *  - 零第三方重型渲染引擎依赖：直接在 WebGPU Compute Shader 中完成视锥裁剪、3D->2D 雅可比
 *    协方差投影、4-bit GPU 并行基数排序（8 趟零 CPU 回读），再用 DrawIndirect 单次绘制所有
 *    各向异性高斯椭圆；
 *  - 与 `Mesh3DViewer` / `@sparkjsdev/spark` 保持一致的 2.5D 微视差（默认）与自由 6DoF 轨道交互。
 *  - 当环境无 WebGPU（或适配器/设备创建失败）时返回 `null`，由上层自动降级到 WebGL2。
 */

import { parseSpatial3dgsPayload } from './spatial3dgsParser.js'

const WG_SIZE = 256
const RADIX_BITS = 4
const RADIX_BUCKETS = 16
const MAX_PREVIEW_EDGE = 320

function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
  )
}

function capturePreviewDataUrl(sourceCanvas, maxEdge = MAX_PREVIEW_EDGE) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return ''
  const size = Math.max(64, Math.round(Number(maxEdge) || MAX_PREVIEW_EDGE))
  const out = document.createElement('canvas')
  out.width = size
  out.height = size
  const ctx = out.getContext('2d')
  if (!ctx) return ''
  ctx.fillStyle = '#0e1014'
  ctx.fillRect(0, 0, size, size)
  const scale = Math.max(size / sourceCanvas.width, size / sourceCanvas.height)
  const drawW = sourceCanvas.width * scale
  const drawH = sourceCanvas.height * scale
  const drawX = (size - drawW) * 0.5
  const drawY = (size - drawH) * 0.5
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(sourceCanvas, drawX, drawY, drawW, drawH)
  return out.toDataURL('image/png')
}

function computeCameraMatrices(eye, target, fovDeg, aspect, near = 0.02, far = 200) {
  let fx = target[0] - eye[0]
  let fy = target[1] - eye[1]
  let fz = target[2] - eye[2]
  const fLen = Math.hypot(fx, fy, fz) || 1
  fx /= fLen
  fy /= fLen
  fz /= fLen

  // right = normalize(forward x worldUp(0,1,0))
  let rx = -fz
  let ry = 0
  let rz = fx
  const rLen = Math.hypot(rx, ry, rz) || 1
  rx /= rLen
  ry /= rLen
  rz /= rLen

  // up = cross(right, forward)
  const ux = ry * fz - rz * fy
  const uy = rz * fx - rx * fz
  const uz = rx * fy - ry * fx

  // Column-major 4x4 view matrix (world -> RUB view space looking down -Z)
  const view = new Float32Array([
    rx, ux, -fx, 0,
    ry, uy, -fy, 0,
    rz, uz, -fz, 0,
    -(rx * eye[0] + ry * eye[1] + rz * eye[2]),
    -(ux * eye[0] + uy * eye[1] + uz * eye[2]),
    fx * eye[0] + fy * eye[1] + fz * eye[2],
    1,
  ])

  const f = 1.0 / Math.tan((fovDeg * Math.PI) / 360.0)
  const nf = near - far
  const proj = new Float32Array([
    f / Math.max(aspect, 1e-4), 0, 0, 0,
    0, f, 0, 0,
    0, 0, far / nf, -1,
    0, 0, (near * far) / nf, 0,
  ])
  return { view, proj }
}

const PREPROCESS_WGSL = /* wgsl */ `
struct Params {
  view: mat4x4<f32>,
  proj: mat4x4<f32>,
  viewport: vec4<f32>, // width, height, focalX, focalY
  counts: vec4<u32>,   // numSplats, paddedSplats, 0, 0
};

struct DrawArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};

struct ProjectedSplat {
  centerNdc: vec2<f32>,
  axis1Ndc: vec2<f32>,
  axis2Ndc: vec2<f32>,
  color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> gaussPosOpac: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> gaussQuat: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> gaussScale: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> gaussColor: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> drawArgs: DrawArgs;
@group(0) @binding(6) var<storage, read_write> projected: array<ProjectedSplat>;
@group(0) @binding(7) var<storage, read_write> sortKeys: array<u32>;
@group(0) @binding(8) var<storage, read_write> sortVals: array<u32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let padded = params.counts.y;
  if (idx >= padded) {
    return;
  }
  sortKeys[idx] = 0xffffffffu;
  sortVals[idx] = idx;

  if (idx >= params.counts.x) {
    return;
  }

  let po = gaussPosOpac[idx];
  let opac = po.w;
  if (opac < (1.0 / 255.0)) {
    return;
  }

  let pView = params.view * vec4<f32>(po.xyz, 1.0);
  let z = -pView.z;
  if (z <= 0.04) {
    return;
  }

  let pClip = params.proj * pView;
  if (pClip.w <= 1e-5) {
    return;
  }
  let ndc = pClip.xy / pClip.w;
  if (abs(ndc.x) > 1.38 || abs(ndc.y) > 1.38) {
    return;
  }

  let q = gaussQuat[idx];
  let x = q.x;
  let y = q.y;
  let zq = q.z;
  let w = q.w;
  let s = gaussScale[idx].xyz;

  // 列向量构造 R * diag(s)
  let c0 = vec3<f32>(
    1.0 - 2.0 * (y * y + zq * zq),
    2.0 * (x * y + w * zq),
    2.0 * (x * zq - w * y)
  ) * s.x;
  let c1 = vec3<f32>(
    2.0 * (x * y - w * zq),
    1.0 - 2.0 * (x * x + zq * zq),
    2.0 * (y * zq + w * x)
  ) * s.y;
  let c2 = vec3<f32>(
    2.0 * (x * zq + w * y),
    2.0 * (y * zq - w * x),
    1.0 - 2.0 * (x * x + y * y)
  ) * s.z;

  // 旋转到相机空间再构建对称协方差矩阵
  let W = mat3x3<f32>(params.view[0].xyz, params.view[1].xyz, params.view[2].xyz);
  let m0 = W * c0;
  let m1 = W * c1;
  let m2 = W * c2;
  let M = mat3x3<f32>(m0, m1, m2);
  let MT = transpose(M);
  let V = M * MT;

  let width = params.viewport.x;
  let height = params.viewport.y;
  let fx = params.viewport.z;
  let fy = params.viewport.w;

  let limx = 1.35 * (width * 0.5) / fx;
  let limy = 1.35 * (height * 0.5) / fy;
  let tx = clamp(pView.x / z, -limx, limx) * z;
  let ty = clamp(pView.y / z, -limy, limy) * z;

  let j0 = vec3<f32>(fx / z, 0.0, fx * tx / (z * z));
  let j1 = vec3<f32>(0.0, fy / z, fy * ty / (z * z));

  let a = dot(j0, V * j0) + 0.3;
  let b = dot(j0, V * j1);
  let c = dot(j1, V * j1) + 0.3;

  let det = a * c - b * b;
  if (det <= 1e-6) {
    return;
  }

  let mid = 0.5 * (a + c);
  let disc = sqrt(max(0.0, mid * mid - det));
  let lambda1 = mid + disc;
  let lambda2 = max(0.05, mid - disc);

  let maxRadPx = min(max(width, height) * 0.75, 512.0);
  let r1 = min(3.0 * sqrt(lambda1), maxRadPx);
  let r2 = min(3.0 * sqrt(lambda2), maxRadPx);
  if (r1 < 0.25 && r2 < 0.25) {
    return;
  }

  let vA = vec2<f32>(lambda1 - c, b);
  let vB = vec2<f32>(b, lambda1 - a);
  let lenA = dot(vA, vA);
  let lenB = dot(vB, vB);
  var e1 = vec2<f32>(1.0, 0.0);
  if (lenA >= lenB && lenA > 1e-10) {
    e1 = vA / sqrt(lenA);
  } else if (lenB > 1e-10) {
    e1 = vB / sqrt(lenB);
  }
  let e2 = vec2<f32>(-e1.y, e1.x);

  let pxToNdc = vec2<f32>(2.0 / width, 2.0 / height);
  let outSlot = atomicAdd(&drawArgs.instanceCount, 1u);

  projected[outSlot] = ProjectedSplat(
    ndc,
    e1 * r1 * pxToNdc,
    e2 * r2 * pxToNdc,
    vec4<f32>(gaussColor[idx].xyz, opac)
  );
  // 对正向浮点深度按位取反 -> 远深度对应更小无符号键 -> 升序排序即严格由远及近（Back-to-Front）
  sortKeys[outSlot] = 0xffffffffu ^ bitcast<u32>(clamp(z, 0.0, 1e6));
  sortVals[outSlot] = outSlot;
}
`

const RADIX_COUNT_WGSL = /* wgsl */ `
struct RadixUniforms {
  bitOffset: u32,
  numWorkgroups: u32,
  paddedCount: u32,
  pad0: u32,
};

@group(0) @binding(0) var<uniform> cfg: RadixUniforms;
@group(0) @binding(1) var<storage, read> keysIn: array<u32>;
@group(0) @binding(2) var<storage, read_write> wgHist: array<u32>;

var<workgroup> localBins: array<atomic<u32>, 16>;

@compute @workgroup_size(256)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  if (lid.x < 16u) {
    atomicStore(&localBins[lid.x], 0u);
  }
  workgroupBarrier();

  if (gid.x < cfg.paddedCount) {
    let digit = (keysIn[gid.x] >> cfg.bitOffset) & 0xfu;
    atomicAdd(&localBins[digit], 1u);
  }
  workgroupBarrier();

  if (lid.x < 16u) {
    wgHist[lid.x * cfg.numWorkgroups + wid.x] = atomicLoad(&localBins[lid.x]);
  }
}
`

const RADIX_SCAN_WGSL = /* wgsl */ `
struct RadixUniforms {
  bitOffset: u32,
  numWorkgroups: u32,
  paddedCount: u32,
  pad0: u32,
};

@group(0) @binding(0) var<uniform> cfg: RadixUniforms;
@group(0) @binding(1) var<storage, read_write> wgHist: array<u32>;

var<workgroup> threadTotals: array<u32, 256>;
var<workgroup> scratch: array<u32, 256>;

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
  let totalLen = 16u * cfg.numWorkgroups;
  let chunk = (totalLen + 255u) / 256u;
  let start = lid.x * chunk;
  let end = min(start + chunk, totalLen);

  var acc = 0u;
  for (var i = start; i < end; i = i + 1u) {
    acc = acc + wgHist[i];
  }
  threadTotals[lid.x] = acc;
  workgroupBarrier();

  // Hillis-Steele exclusive prefix sum over 256 partial sums
  scratch[lid.x] = threadTotals[lid.x];
  workgroupBarrier();
  for (var step = 1u; step < 256u; step = step << 1u) {
    let addVal = select(0u, scratch[lid.x - step], lid.x >= step);
    workgroupBarrier();
    scratch[lid.x] = scratch[lid.x] + addVal;
    workgroupBarrier();
  }
  var running = scratch[lid.x] - threadTotals[lid.x];
  for (var i = start; i < end; i = i + 1u) {
    let val = wgHist[i];
    wgHist[i] = running;
    running = running + val;
  }
}
`

const RADIX_SCATTER_WGSL = /* wgsl */ `
struct RadixUniforms {
  bitOffset: u32,
  numWorkgroups: u32,
  paddedCount: u32,
  pad0: u32,
};

@group(0) @binding(0) var<uniform> cfg: RadixUniforms;
@group(0) @binding(1) var<storage, read> keysIn: array<u32>;
@group(0) @binding(2) var<storage, read> valsIn: array<u32>;
@group(0) @binding(3) var<storage, read> wgOffsets: array<u32>;
@group(0) @binding(4) var<storage, read_write> keysOut: array<u32>;
@group(0) @binding(5) var<storage, read_write> valsOut: array<u32>;

var<workgroup> flags: array<u32, 256>;
var<workgroup> scanA: array<u32, 256>;

@compute @workgroup_size(256)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let active = gid.x < cfg.paddedCount;
  let k = select(0xffffffffu, keysIn[gid.x], active);
  let v = select(0u, valsIn[gid.x], active);
  let digit = (k >> cfg.bitOffset) & 0xfu;

  var localRank = 0u;
  for (var b = 0u; b < 16u; b = b + 1u) {
    let matchBit = select(0u, 1u, active && digit == b);
    flags[lid.x] = matchBit;
    scanA[lid.x] = matchBit;
    workgroupBarrier();
    for (var step = 1u; step < 256u; step = step << 1u) {
      let addVal = select(0u, scanA[lid.x - step], lid.x >= step);
      workgroupBarrier();
      scanA[lid.x] = scanA[lid.x] + addVal;
      workgroupBarrier();
    }
    if (active && digit == b) {
      localRank = scanA[lid.x] - matchBit;
    }
    workgroupBarrier();
  }

  if (active) {
    let dst = wgOffsets[digit * cfg.numWorkgroups + wid.x] + localRank;
    keysOut[dst] = k;
    valsOut[dst] = v;
  }
}
`

const RENDER_WGSL = /* wgsl */ `
struct ProjectedSplat {
  centerNdc: vec2<f32>,
  axis1Ndc: vec2<f32>,
  axis2Ndc: vec2<f32>,
  color: vec4<f32>,
};

@group(0) @binding(0) var<storage, read> projected: array<ProjectedSplat>;
@group(0) @binding(1) var<storage, read> sortedIds: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) offsetSigma: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@vertex
fn vsMain(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> VsOut {
  let splatId = sortedIds[iid];
  let s = projected[splatId];

  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  let quad = corners[vid];
  let posNdc = s.centerNdc + s.axis1Ndc * quad.x + s.axis2Ndc * quad.y;

  var out: VsOut;
  out.pos = vec4<f32>(posNdc, 0.0, 1.0);
  out.offsetSigma = quad * 3.0;
  out.color = s.color;
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4<f32> {
  let power = -0.5 * dot(in.offsetSigma, in.offsetSigma);
  if (power < -4.5) {
    discard;
  }
  let alpha = min(0.99, in.color.w * exp(power));
  if (alpha < (1.0 / 255.0)) {
    discard;
  }
  return vec4<f32>(in.color.rgb * alpha, alpha);
}
`

export async function mountSpatial3dgsWebGPU(
  host,
  bytes,
  { fileName = 'scene.spz', signal, onLost, onPreview } = {},
) {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null

  let adapter = null
  let device = null
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter || signal?.aborted) return null
    device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: Math.min(
          adapter.limits?.maxStorageBufferBindingSize || 128 * 1024 * 1024,
          256 * 1024 * 1024,
        ),
      },
    })
  } catch {
    return null
  }
  if (!device || signal?.aborted) return null

  let parsed
  try {
    parsed = await parseSpatial3dgsPayload(bytes, fileName)
  } catch {
    device.destroy()
    return null
  }
  if (signal?.aborted || !parsed || !parsed.count) {
    device.destroy()
    return null
  }

  const numSplats = parsed.count
  const paddedSplats = Math.ceil(numSplats / WG_SIZE) * WG_SIZE
  const numWorkgroups = Math.max(1, paddedSplats / WG_SIZE)

  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-label', host.getAttribute('aria-label') || '3DGS')
  canvas.setAttribute('tabindex', '0')
  const context = canvas.getContext('webgpu')
  if (!context) {
    device.destroy()
    return null
  }
  const format = navigator.gpu.getPreferredCanvasFormat()
  context.configure({ device, format, alphaMode: 'premultiplied' })

  const createUploadBuffer = (typedArray, usage) => {
    const byteLength = Math.max(16, typedArray.byteLength)
    const buffer = device.createBuffer({
      size: byteLength,
      usage: usage | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(buffer, 0, typedArray)
    return buffer
  }

  const posOpacBuf = createUploadBuffer(parsed.posOpac, GPUBufferUsage.STORAGE)
  const quatBuf = createUploadBuffer(parsed.quats, GPUBufferUsage.STORAGE)
  const scaleBuf = createUploadBuffer(parsed.scales, GPUBufferUsage.STORAGE)
  const colorBuf = createUploadBuffer(parsed.colors, GPUBufferUsage.STORAGE)

  const projectedBuf = device.createBuffer({
    size: paddedSplats * 40, // vec2*3 (24B) -> align(16) wait! ProjectedSplat layout check below!
    usage: GPUBufferUsage.STORAGE,
  })
  // Wait: verify WGSL struct alignment for ProjectedSplat:
  // centerNdc(0..8), axis1Ndc(8..16), axis2Ndc(16..24), padding(24..32), color vec4(32..48) -> stride = 48 bytes!
  projectedBuf.destroy()
  const projectedStorageBuf = device.createBuffer({
    size: paddedSplats * 48,
    usage: GPUBufferUsage.STORAGE,
  })

  const drawArgsBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  const keysA = device.createBuffer({ size: paddedSplats * 4, usage: GPUBufferUsage.STORAGE })
  const keysB = device.createBuffer({ size: paddedSplats * 4, usage: GPUBufferUsage.STORAGE })
  const valsA = device.createBuffer({ size: paddedSplats * 4, usage: GPUBufferUsage.STORAGE })
  const valsB = device.createBuffer({ size: paddedSplats * 4, usage: GPUBufferUsage.STORAGE })
  const wgHistBuf = device.createBuffer({
    size: Math.max(64, RADIX_BUCKETS * numWorkgroups * 4),
    usage: GPUBufferUsage.STORAGE,
  })

  const paramsUniformBuf = device.createBuffer({
    size: 160,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  // 8 个独立 16B radix pass uniform（bitOffset = 0,4,8,...,28），避免同 encoder 队列覆写
  const passUniformBufs = []
  for (let pass = 0; pass < 8; pass += 1) {
    const uBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(
      uBuf,
      0,
      new Uint32Array([pass * RADIX_BITS, numWorkgroups, paddedSplats, 0]),
    )
    passUniformBufs.push(uBuf)
  }

  let preprocessPipeline
  let radixCountPipeline
  let radixScanPipeline
  let radixScatterPipeline
  let renderPipeline
  try {
    preprocessPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: PREPROCESS_WGSL }),
        entryPoint: 'main',
      },
    })
    radixCountPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: RADIX_COUNT_WGSL }),
        entryPoint: 'main',
      },
    })
    radixScanPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: RADIX_SCAN_WGSL }),
        entryPoint: 'main',
      },
    })
    radixScatterPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: RADIX_SCATTER_WGSL }),
        entryPoint: 'main',
      },
    })
    const renderShader = device.createShaderModule({ code: RENDER_WGSL })
    renderPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: renderShader, entryPoint: 'vsMain' },
      fragment: {
        module: renderShader,
        entryPoint: 'fsMain',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list' },
    })
  } catch {
    device.destroy()
    return null
  }

  const preprocessBg = device.createBindGroup({
    layout: preprocessPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: paramsUniformBuf } },
      { binding: 1, resource: { buffer: posOpacBuf } },
      { binding: 2, resource: { buffer: quatBuf } },
      { binding: 3, resource: { buffer: scaleBuf } },
      { binding: 4, resource: { buffer: colorBuf } },
      { binding: 5, resource: { buffer: drawArgsBuf } },
      { binding: 6, resource: { buffer: projectedStorageBuf } },
      { binding: 7, resource: { buffer: keysA } },
      { binding: 8, resource: { buffer: valsA } },
    ],
  })

  const radixBindGroups = passUniformBufs.map((uBuf, pass) => {
    const ping = pass % 2 === 0
    const kIn = ping ? keysA : keysB
    const vIn = ping ? valsA : valsB
    const kOut = ping ? keysB : keysA
    const vOut = ping ? valsB : valsA
    return {
      count: device.createBindGroup({
        layout: radixCountPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uBuf } },
          { binding: 1, resource: { buffer: kIn } },
          { binding: 2, resource: { buffer: wgHistBuf } },
        ],
      }),
      scan: device.createBindGroup({
        layout: radixScanPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uBuf } },
          { binding: 1, resource: { buffer: wgHistBuf } },
        ],
      }),
      scatter: device.createBindGroup({
        layout: radixScatterPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uBuf } },
          { binding: 1, resource: { buffer: kIn } },
          { binding: 2, resource: { buffer: vIn } },
          { binding: 3, resource: { buffer: wgHistBuf } },
          { binding: 4, resource: { buffer: kOut } },
          { binding: 5, resource: { buffer: vOut } },
        ],
      }),
    }
  })

  // 8 趟（偶数趟）后结果正好回到 keysA / valsA
  const renderBg = device.createBindGroup({
    layout: renderPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: projectedStorageBuf } },
      { binding: 1, resource: { buffer: valsA } },
    ],
  })

  // 相机初始态对齐 ml-sharp 原点视角
  const [cx, cy, cz] = parsed.bbox.center
  const [minX, minY, minZ] = parsed.bbox.min
  const [maxX, maxY, maxZ] = parsed.bbox.max
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 2
  const focusZ = cz < -0.15 ? cz : -Math.max(1.5, Math.min(8.0, diag * 0.6))
  const target = [Number.isFinite(cx) ? cx : 0, Number.isFinite(cy) ? cy : 0, Number.isFinite(focusZ) ? focusZ : -2.2]
  const parallaxSpan = Math.max(0.08, Math.min(0.45, Math.abs(target[2]) * 0.14))

  const homeDist = Math.hypot(target[0], target[1], target[2]) || 2.2
  let yaw = Math.atan2(-target[0], -target[2])
  let pitch = Math.asin(Math.max(-0.99, Math.min(0.99, -target[1] / homeDist)))
  let orbitDist = homeDist
  const orbitTarget = [...target]

  let mode = 'parallax'
  let pointerX = 0
  let pointerY = 0
  let pointerHover = false
  let curX = 0
  let curY = 0
  let disposed = false
  let rafId = 0
  let previewCaptured = false
  const startedAt = performance.now()
  const resetDrawArgs = new Uint32Array([6, 0, 0, 0])
  const uniformStaging = new ArrayBuffer(160)
  const uniformF32 = new Float32Array(uniformStaging)
  const uniformU32 = new Uint32Array(uniformStaging)

  host.append(canvas)

  device.lost?.then((info) => {
    if (!disposed && info.reason !== 'destroyed') onLost?.()
  })

  const renderFrame = (eye, lookTarget) => {
    if (disposed || document.hidden) return
    const width = Math.max(canvas.width, 1)
    const height = Math.max(canvas.height, 1)
    const fovDeg = 50
    const { view, proj } = computeCameraMatrices(eye, lookTarget, fovDeg, width / height)
    const fx = 0.5 * width * proj[0]
    const fy = 0.5 * height * proj[5]

    uniformF32.set(view, 0)
    uniformF32.set(proj, 16)
    uniformF32[32] = width
    uniformF32[33] = height
    uniformF32[34] = fx
    uniformF32[35] = fy
    uniformU32[36] = numSplats
    uniformU32[37] = paddedSplats
    uniformU32[38] = 0
    uniformU32[39] = 0

    device.queue.writeBuffer(paramsUniformBuf, 0, uniformStaging)
    device.queue.writeBuffer(drawArgsBuf, 0, resetDrawArgs)

    const encoder = device.createCommandEncoder()
    const cPass = encoder.beginComputePass()
    cPass.setPipeline(preprocessPipeline)
    cPass.setBindGroup(0, preprocessBg)
    cPass.dispatchWorkgroups(numWorkgroups)

    for (let pass = 0; pass < 8; pass += 1) {
      const bgs = radixBindGroups[pass]
      cPass.setPipeline(radixCountPipeline)
      cPass.setBindGroup(0, bgs.count)
      cPass.dispatchWorkgroups(numWorkgroups)

      cPass.setPipeline(radixScanPipeline)
      cPass.setBindGroup(0, bgs.scan)
      cPass.dispatchWorkgroups(1)

      cPass.setPipeline(radixScatterPipeline)
      cPass.setBindGroup(0, bgs.scatter)
      cPass.dispatchWorkgroups(numWorkgroups)
    }
    cPass.end()

    const rPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(),
          loadOp: 'clear',
          clearValue: { r: 0.05, g: 0.06, b: 0.08, a: 1 },
          storeOp: 'store',
        },
      ],
    })
    rPass.setPipeline(renderPipeline)
    rPass.setBindGroup(0, renderBg)
    rPass.drawIndirect(drawArgsBuf, 0)
    rPass.end()

    device.queue.submit([encoder.finish()])
  }

  const currentCamera = () => {
    if (mode === 'parallax') {
      return {
        eye: [curX * parallaxSpan, -curY * parallaxSpan * 0.72, 0],
        target,
      }
    }
    const cosP = Math.cos(pitch)
    const eye = [
      orbitTarget[0] + orbitDist * cosP * Math.sin(yaw),
      orbitTarget[1] + orbitDist * Math.sin(pitch),
      orbitTarget[2] + orbitDist * cosP * Math.cos(yaw),
    ]
    return { eye, target: orbitTarget }
  }

  const step = (now) => {
    rafId = 0
    if (disposed || document.hidden) return
    if (mode === 'parallax') {
      let targetX = pointerX
      let targetY = pointerY
      if (!pointerHover && !prefersReducedMotion()) {
        const elapsed = (now - startedAt) * 0.001
        targetX = Math.sin(elapsed * 0.85) * 0.42
        targetY = Math.cos(elapsed * 0.62) * 0.25
      }
      curX += (targetX - curX) * 0.12
      curY += (targetY - curY) * 0.12
      const cam = currentCamera()
      renderFrame(cam.eye, cam.target)
      if (!prefersReducedMotion() || pointerHover || Math.abs(targetX - curX) > 1e-3) {
        rafId = window.requestAnimationFrame(step)
      }
    } else {
      const cam = currentCamera()
      renderFrame(cam.eye, cam.target)
    }
  }

  const wake = () => {
    if (!disposed && !document.hidden && !rafId) {
      rafId = window.requestAnimationFrame(step)
    }
  }

  const resize = () => {
    if (disposed) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = Math.max(Math.round((host.clientWidth || 1) * dpr), 1)
    const h = Math.max(Math.round((host.clientHeight || 1) * dpr), 1)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    const cam = currentCamera()
    renderFrame(cam.eye, cam.target)
    if (!previewCaptured && typeof onPreview === 'function') {
      previewCaptured = true
      window.requestAnimationFrame(() => {
        if (disposed) return
        try {
          const dataUrl = capturePreviewDataUrl(canvas, MAX_PREVIEW_EDGE)
          if (dataUrl) onPreview(dataUrl)
        } catch {}
      })
    }
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
  observer?.observe(host)

  let dragButton = -1
  let lastClientX = 0
  let lastClientY = 0
  const onPointerDown = (event) => {
    if (mode !== 'orbit') return
    dragButton = event.button
    lastClientX = event.clientX
    lastClientY = event.clientY
    canvas.setPointerCapture?.(event.pointerId)
  }
  const onPointerMove = (event) => {
    if (mode === 'parallax') {
      const rect = canvas.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      pointerHover = true
      pointerX = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1))
      pointerY = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1))
      wake()
      return
    }
    if (dragButton < 0) return
    const dx = event.clientX - lastClientX
    const dy = event.clientY - lastClientY
    lastClientX = event.clientX
    lastClientY = event.clientY
    if (dragButton === 2 || event.shiftKey) {
      const panScale = orbitDist * 0.0018
      orbitTarget[0] -= dx * panScale * Math.cos(yaw)
      orbitTarget[2] += dx * panScale * Math.sin(yaw)
      orbitTarget[1] += dy * panScale
    } else {
      yaw -= dx * 0.006
      pitch = Math.max(-1.45, Math.min(1.45, pitch + dy * 0.006))
    }
    wake()
  }
  const onPointerUp = () => { dragButton = -1 }
  const onPointerLeave = () => {
    dragButton = -1
    if (mode === 'parallax') {
      pointerHover = false
      pointerX = 0
      pointerY = 0
      wake()
    }
  }
  const onWheel = (event) => {
    if (mode !== 'orbit') return
    event.preventDefault()
    orbitDist = Math.max(0.2, Math.min(25, orbitDist * Math.exp(event.deltaY * 0.001)))
    wake()
  }
  const onContextMenu = (event) => {
    if (mode === 'orbit') event.preventDefault()
  }

  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointerleave', onPointerLeave)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('contextmenu', onContextMenu)

  const visibility = () => {
    if (!document.hidden) {
      resize()
      wake()
    } else if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
  document.addEventListener('visibilitychange', visibility)

  resize()
  wake()

  const reset = () => {
    pointerX = 0
    pointerY = 0
    curX = 0
    curY = 0
    yaw = Math.atan2(-target[0], -target[2])
    pitch = Math.asin(Math.max(-0.99, Math.min(0.99, -target[1] / homeDist)))
    orbitDist = homeDist
    orbitTarget[0] = target[0]
    orbitTarget[1] = target[1]
    orbitTarget[2] = target[2]
    const cam = currentCamera()
    renderFrame(cam.eye, cam.target)
    wake()
  }

  const setInteractionMode = (nextMode) => {
    mode = nextMode === 'orbit' ? 'orbit' : 'parallax'
    if (mode === 'parallax') reset()
    else wake()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (rafId) window.cancelAnimationFrame(rafId)
    observer?.disconnect()
    document.removeEventListener('visibilitychange', visibility)
    canvas.removeEventListener('pointerdown', onPointerDown)
    canvas.removeEventListener('pointermove', onPointerMove)
    canvas.removeEventListener('pointerup', onPointerUp)
    canvas.removeEventListener('pointerleave', onPointerLeave)
    canvas.removeEventListener('wheel', onWheel)
    canvas.removeEventListener('contextmenu', onContextMenu)
    for (const buf of [
      posOpacBuf,
      quatBuf,
      scaleBuf,
      colorBuf,
      projectedStorageBuf,
      drawArgsBuf,
      keysA,
      keysB,
      valsA,
      valsB,
      wgHistBuf,
      paramsUniformBuf,
      ...passUniformBufs,
    ]) {
      buf.destroy()
    }
    canvas.remove()
    device.destroy()
  }

  signal?.addEventListener('abort', dispose, { once: true })

  return {
    backend: 'webgpu',
    setInteractionMode,
    reset,
    getStats: () => ({ splats: numSplats, backend: 'webgpu' }),
    dispose,
  }
}
