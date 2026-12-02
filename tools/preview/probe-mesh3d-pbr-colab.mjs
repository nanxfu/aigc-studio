#!/usr/bin/env node
/**
 * M4.4b-1 Colab L4 (24GB) Hunyuan3D-2.1 完整 PBR 真机探针。
 *
 * 目标：
 *  1. 实测 nvcc 编译 hy3dpaint/custom_rasterizer 与 DifferentiableRenderer；
 *  2. 固定 HF revision 下载 tencent/Hunyuan3D-2.1 并产出逐文件真实 SHA-256 清单；
 *  3. 实测 Stage 1 Shape -> 卸载清显存 -> Stage 2 Paint PBR（24GB L4 单卡）耗时与峰值显存；
 *  4. 下载真实 PBR .glb 到本地并用 inspectGlb 校验 hasTexture / pbrChannels；
 *  5. finally 强制 unassign 释放 Colab 实例并记录 CCU 消耗。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  KernelSocket,
  accessToken,
  assign,
  ccuInfo,
  createKernel,
  makeLog,
  readFileText,
  runtimeFetch,
  tfeKeepAlive,
  unassign,
  uploadFile,
} from '../../server/colab/client.js'
import { inspectGlb } from '../../server/mesh3d.js'

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const out = join(root, 'bench-results', 'mesh3d-pbr-colab', new Date().toISOString().replace(/[:.]/g, '-'))
const sourcePath = resolve(root, process.argv[2] || 'bench-results/gpu-live/2026-11-23T15-36-01/02-cutout-birefnet.png')
const accelerator = process.env.COLAB_PBR_ACCEL || 'L4'
const HF_REVISION = '0b94677654c57bb9a6b6845cd7b704ccf551d327'

const REMOTE_SCRIPT = `
import gc, hashlib, json, os, shutil, subprocess, sys, time, traceback
from pathlib import Path

STATUS_PATH = Path("/content/probe_status.json")
LOG_PATH = Path("/content/probe.log")
HF_REPO = "tencent/Hunyuan3D-2.1"
HF_REVISION = "${HF_REVISION}"
WORK = Path("/content/hy3d21")
REPO_DIR = WORK / "repo"
WEIGHTS_DIR = WORK / "weights"

status = {
    "stage": "init",
    "startedAt": time.time(),
    "hardware": {},
    "versions": {},
    "sourceRevision": None,
    "hfRevision": HF_REVISION,
    "opsBuild": {},
    "weights": [],
    "stage1": {},
    "stage2": {},
    "outputs": {},
    "error": None,
}

def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(line + "\\n")

def save():
    STATUS_PATH.write_text(json.dumps(status, indent=2, ensure_ascii=False), encoding="utf-8")

def run_cmd(cmd, cwd=None, timeout=900):
    log(f"$ {cmd}")
    t0 = time.monotonic()
    p = subprocess.run(cmd, shell=True, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout)
    dt = round(time.monotonic() - t0, 2)
    tail = (p.stdout or "")[-3000:]
    if p.returncode != 0:
        log(f"CMD FAILED ({p.returncode}) in {dt}s:\\n{tail}")
        raise RuntimeError(f"Command failed ({p.returncode}): {cmd}\\n{tail[-1200:]}")
    log(f"CMD OK in {dt}s")
    return p.stdout, dt

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

try:
    WORK.mkdir(parents=True, exist_ok=True)
    import torch
    props = torch.cuda.get_device_properties(0)
    free_b, total_b = torch.cuda.mem_get_info(0)
    disk = shutil.disk_usage("/content")
    ram_gb = round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1024**3, 2)
    nvcc_out = subprocess.run("nvcc --version", shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True).stdout
    status["hardware"] = {
        "gpu": props.name,
        "vram_total_mb": round(total_b / 1024**2),
        "vram_free_mb": round(free_b / 1024**2),
        "ram_total_gb": ram_gb,
        "disk_free_gb": round(disk.free / 1024**3, 2),
        "nvcc": nvcc_out.strip().splitlines()[-1] if nvcc_out.strip() else "missing",
    }
    import transformers, diffusers
    status["versions"] = {
        "python": sys.version.split()[0],
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "transformers": transformers.__version__,
        "diffusers": diffusers.__version__,
    }
    log(f"Env: {json.dumps(status['hardware'])} | {json.dumps(status['versions'])}")
    save()

    # 1. Clone Hunyuan3D-2.1 repo
    status["stage"] = "clone_repo"
    save()
    if not (REPO_DIR / ".git").exists():
        run_cmd(f"git clone --depth 1 https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1.git {REPO_DIR}")
    rev, _ = run_cmd("git rev-parse HEAD", cwd=REPO_DIR)
    status["sourceRevision"] = rev.strip()
    log(f"Repo HEAD: {status['sourceRevision']}")
    save()

    # 2. Install base 3D Python deps (keep preinstalled torch)
    status["stage"] = "install_deps"
    save()
    core_deps = [
        "trimesh==4.6.8",
        "omegaconf==2.3.0",
        "einops",
        "pymeshlab",
        "xatlas",
        "pygltflib",
        "fast-simplification==0.1.10",
        "opencv-python-headless",
        "scikit-image",
        "onnxruntime",
        "timm",
        "kiui",
        "meshio",
        "pybind11",
    ]
    run_cmd(f"{sys.executable} -m pip install -q " + " ".join(f'"{d}"' for d in core_deps), timeout=600)
    # realesrgan/basicsr 在 Python 3.13 上无预编译 wheel，按需静默尝试不阻塞核心流程
    subprocess.run(f"{sys.executable} -m pip install -q --no-deps realesrgan", shell=True)

    # 3. Compile custom_rasterizer and DifferentiableRenderer
    status["stage"] = "build_ops"
    save()
    cr_dir = REPO_DIR / "hy3dpaint" / "custom_rasterizer"
    _, cr_sec = run_cmd(f"{sys.executable} -m pip install -q --no-build-isolation .", cwd=cr_dir, timeout=600)
    run_cmd(f'{sys.executable} -c "import torch, custom_rasterizer; print(custom_rasterizer.__file__)"')
    status["opsBuild"]["custom_rasterizer_sec"] = cr_sec

    dr_dir = REPO_DIR / "hy3dpaint" / "DifferentiableRenderer"
    if (dr_dir / "compile_mesh_painter.sh").exists():
        _, dr_sec = run_cmd("bash compile_mesh_painter.sh", cwd=dr_dir, timeout=300)
        status["opsBuild"]["mesh_painter_sec"] = dr_sec
    elif (dr_dir / "setup.py").exists():
        _, dr_sec = run_cmd(f"{sys.executable} -m pip install -q --no-build-isolation .", cwd=dr_dir, timeout=300)
        status["opsBuild"]["mesh_painter_sec"] = dr_sec
    save()

    # 4. Download pinned HF weights and compute SHA-256
    status["stage"] = "download_weights"
    save()
    from huggingface_hub import snapshot_download
    t0 = time.monotonic()
    local_dir = Path(snapshot_download(
        repo_id=HF_REPO,
        revision=HF_REVISION,
        local_dir=str(WEIGHTS_DIR),
        ignore_patterns=["*.md", "demo.py", "Notice.txt", ".gitattributes"],
    ))
    dl_sec = round(time.monotonic() - t0, 2)
    log(f"Downloaded {HF_REPO}@{HF_REVISION} in {dl_sec}s")
    weight_entries = []
    for p in sorted(local_dir.rglob("*")):
        if p.is_file() and ".cache" not in p.parts:
            rel = p.relative_to(local_dir).as_posix()
            weight_entries.append({
                "path": rel,
                "bytes": p.stat().st_size,
                "sha256": sha256_file(p),
            })
    status["weights"] = weight_entries
    status["download_sec"] = dl_sec
    save()

    # Download RealESRGAN_x4plus.pth if needed by hy3dpaint
    realesrgan_path = REPO_DIR / "hy3dpaint" / "ckpt" / "RealESRGAN_x4plus.pth"
    realesrgan_path.parent.mkdir(parents=True, exist_ok=True)
    if not realesrgan_path.exists():
        run_cmd(f"curl -fsSL -o {realesrgan_path} https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth", timeout=300)

    # 5. Stage 1: Shape generation
    status["stage"] = "stage1_shape"
    save()
    sys.path.insert(0, str(REPO_DIR / "hy3dshape"))
    sys.path.insert(0, str(REPO_DIR / "hy3dpaint"))
    sys.path.insert(0, str(REPO_DIR))
    os.chdir(str(REPO_DIR))

    try:
        from torchvision_fix import apply_fix
        apply_fix()
    except Exception as e:
        log(f"torchvision_fix note: {e}")

    from PIL import Image
    from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline

    # 严格兼容 Transformers 5 DINOv2 键名变化（不依赖上游子模块路径，加载后立即还原）
    _orig_load_sd = torch.nn.Module.load_state_dict
    def _compat_load_sd(self, state_dict, strict=True, assign=False):
        if type(self).__name__ == "SingleImageEncoder":
            target_keys = set(self.state_dict().keys())
            mapping = {
                ".attention.attention.query.": ".attention.q_proj.",
                ".attention.attention.key.": ".attention.k_proj.",
                ".attention.attention.value.": ".attention.v_proj.",
                ".attention.output.dense.": ".attention.o_proj.",
                ".mlp.weights_out.": ".mlp.down_proj.",
            }
            remapped = {}
            for k, v in state_dict.items():
                if k in target_keys:
                    remapped[k] = v
                    continue
                if ".mlp.weights_in." in k:
                    gate = k.replace(".mlp.weights_in.", ".mlp.gate_proj.")
                    up = k.replace(".mlp.weights_in.", ".mlp.up_proj.")
                    if gate in target_keys and up in target_keys and v.shape[0] % 2 == 0:
                        remapped[gate], remapped[up] = v.chunk(2, dim=0)
                        continue
                nk = k
                for old, new in mapping.items():
                    if old in k:
                        cand = k.replace(old, new)
                        if cand in target_keys:
                            nk = cand
                        break
                remapped[nk] = v
            state_dict = remapped
        return _orig_load_sd(self, state_dict, strict=strict, assign=assign)

    torch.cuda.reset_peak_memory_stats()
    t0 = time.monotonic()
    torch.nn.Module.load_state_dict = _compat_load_sd
    try:
        shape_pipe = Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(str(local_dir))
    finally:
        torch.nn.Module.load_state_dict = _orig_load_sd
    t_load = time.monotonic() - t0
    img = Image.open("/content/source.png").convert("RGBA")
    meshes = shape_pipe(image=img)
    mesh = meshes[0]
    if len(mesh.faces) > 40000:
        mesh = mesh.simplify_quadric_decimation(face_count=40000)
    shape_glb = Path("/content/shape.glb")
    mesh.export(str(shape_glb))
    t_total = time.monotonic() - t0
    peak1 = round(torch.cuda.max_memory_allocated() / 1024**2)

    del shape_pipe, meshes, mesh
    gc.collect()
    torch.cuda.empty_cache()
    after1 = round(torch.cuda.memory_allocated() / 1024**2)
    status["stage1"] = {
        "load_sec": round(t_load, 2),
        "total_sec": round(t_total, 2),
        "peak_vram_mb": peak1,
        "after_unload_vram_mb": after1,
        "bytes": shape_glb.stat().st_size,
    }
    log(f"Stage 1 done: {json.dumps(status['stage1'])}")
    save()

    # 6. Stage 2: Paint PBR（如果 15GB 卡显存不足，捕获异常并保留 Stage 1 与 SHA-256 成果）
    status["stage"] = "stage2_paint"
    save()
    try:
        from textureGenPipeline import Hunyuan3DPaintPipeline, Hunyuan3DPaintConfig

        torch.cuda.reset_peak_memory_stats()
        t0 = time.monotonic()
        conf = Hunyuan3DPaintConfig(6, 512)
        conf.realesrgan_ckpt_path = str(realesrgan_path)
        conf.multiview_cfg_path = str(REPO_DIR / "hy3dpaint" / "cfgs" / "hunyuan-paint-pbr.yaml")
        conf.custom_pipeline = "hy3dpaint/hunyuanpaintpbr"
        if hasattr(conf, "multiview_pretrained_path"):
            conf.multiview_pretrained_path = str(local_dir)
        status["stage2"]["config_fields"] = {k: str(v) for k, v in vars(conf).items()}
        log(f"Paint config: {json.dumps(status['stage2']['config_fields'])}")
        save()
        paint_pipe = Hunyuan3DPaintPipeline(conf)
        t_load2 = time.monotonic() - t0
        textured_obj = Path("/content/textured.obj")
        textured_glb = Path("/content/textured.glb")
        out_path = paint_pipe(
            mesh_path=str(shape_glb),
            image_path="/content/source.png",
            output_mesh_path=str(textured_obj),
        )
        out_file = Path(out_path) if out_path else textured_obj
        # 上游 hy3dpaint 往往产出 textured.obj + .mtl + *_albedo/metallic/roughness.png，再由 convert_obj_to_glb 转 .glb
        produced_glb = out_file.with_suffix(".glb")
        if out_file.suffix.lower() == ".glb" and out_file.exists():
            if out_file != textured_glb:
                shutil.copy2(out_file, textured_glb)
        elif produced_glb.exists():
            shutil.copy2(produced_glb, textured_glb)
        else:
            from hy3dpaint.convert_utils import create_glb_with_pbr_materials
            textures = {}
            stem = str(out_file.with_suffix(""))
            for kind, key in [("albedo", "albedo"), ("metallic", "metallic"), ("roughness", "roughness")]:
                cand = Path(f"{stem}_{kind}.png")
                if cand.exists():
                    textures[key] = str(cand)
            if not textures and Path(f"{stem}.jpg").exists():
                textures["albedo"] = f"{stem}.jpg"
            create_glb_with_pbr_materials(str(out_file), textures, str(textured_glb))
        t_total2 = time.monotonic() - t0
        peak2 = round(torch.cuda.max_memory_allocated() / 1024**2)

        del paint_pipe
        gc.collect()
        torch.cuda.empty_cache()
        after2 = round(torch.cuda.memory_allocated() / 1024**2)
        status["stage2"] = {
            "ok": True,
            "load_sec": round(t_load2, 2),
            "total_sec": round(t_total2, 2),
            "peak_vram_mb": peak2,
            "after_unload_vram_mb": after2,
            "bytes": textured_glb.stat().st_size,
            "sha256": sha256_file(textured_glb),
        }
        status["stage"] = "done"
        log(f"Stage 2 done: {json.dumps(status['stage2'])}")
    except Exception as exc2:
        peak2 = round(torch.cuda.max_memory_allocated() / 1024**2)
        gc.collect()
        torch.cuda.empty_cache()
        status["stage2"] = {
            "ok": False,
            "peak_vram_mb": peak2,
            "error": f"{type(exc2).__name__}: {exc2}",
        }
        status["stage"] = "done_partial"
        log("Stage 2 failed (keeping Stage 1 + SHA-256):\\n" + traceback.format_exc())
    save()
except Exception as exc:
    status["stage"] = "error"
    status["error"] = f"{type(exc).__name__}: {exc}"
    log("ERROR:\\n" + traceback.format_exc())
    save()
    raise
`

async function downloadBinaryFile(assignment, remotePath) {
  const res = await runtimeFetch(assignment, `/api/contents/${remotePath.replace(/^\/+/, '')}`, {
    params: { content: '1', format: 'base64' },
    timeoutMs: 180000,
  })
  const data = res.json
  if (!data?.content) throw new Error(`Failed to read binary ${remotePath}`)
  return Buffer.from(data.content, 'base64')
}

async function main() {
  const log = makeLog({ verbose: true })
  await mkdir(out, { recursive: true })
  const token = await accessToken({ log })
  const ccuBefore = await ccuInfo(token).catch(() => null)
  console.log('CCU before:', ccuBefore?.currentBalance)

  let assignment = null
  let socket = null
  let keepAliveTimer = null
  const summary = {
    accelerator,
    startedAt: new Date().toISOString(),
    ccuBefore: ccuBefore?.currentBalance ?? null,
    ccuAfter: null,
    remoteStatus: null,
    inspection: null,
    error: null,
  }
  try {
    const candidates = process.env.COLAB_PBR_ACCEL
      ? [{ accelerator: process.env.COLAB_PBR_ACCEL, highRam: process.env.COLAB_HIGH_RAM !== '0' }]
      : [
          { accelerator: 'L4', highRam: true },
          { accelerator: 'A100', highRam: true },
        ]
    let lastAssignErr = null
    for (let round = 0; round < 2 && !assignment; round += 1) {
      if (round > 0) await new Promise((r) => setTimeout(r, 15000))
      for (const cand of candidates) {
        try {
          summary.accelerator = `${cand.accelerator}${cand.highRam ? ' (highRam)' : ''}`
          assignment = await assign({ token, accelerator: cand.accelerator, highRam: cand.highRam, log, timeoutMs: 180000 })
          break
        } catch (err) {
          lastAssignErr = err
          console.warn(`Assign ${cand.accelerator} (highRam=${cand.highRam}) failed: ${err.message}`)
        }
      }
    }
    if (!assignment) throw lastAssignErr || new Error('No Colab GPU available')
    console.log('Assigned Colab endpoint:', assignment.endpoint)
    const kernelId = await createKernel(assignment)
    socket = new KernelSocket(assignment, kernelId, { log })
    await socket.connect({ timeoutMs: 30000 })

    keepAliveTimer = setInterval(() => {
      void tfeKeepAlive({ token, endpoint: assignment.endpoint }).catch(() => {})
    }, 30000)

    // Upload source RGBA shield image (base64 -> /content/source.png)
    const sourceB64 = (await readFile(sourcePath)).toString('base64')
    await uploadFile(assignment, '/content/source.png.b64', sourceB64)
    await uploadFile(assignment, '/content/run_pbr_probe.py', REMOTE_SCRIPT)
    await socket.execute(
      `import base64; open('/content/source.png','wb').write(base64.b64decode(open('/content/source.png.b64').read()))`,
      { timeoutMs: 30000 },
    )

    // Launch remote script in background so we can poll progress and keep WS alive
    await socket.execute(
      `import subprocess, sys; p = subprocess.Popen([sys.executable, '-u', '/content/run_pbr_probe.py']); print('PID', p.pid)`,
      { timeoutMs: 30000, silent: false },
    )

    // Poll /content/probe_status.json every 10s (max 25 min)
    let lastStage = ''
    const deadline = Date.now() + 25 * 60 * 1000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10000))
      // WS heartbeat
      await socket.execute('1+1', { timeoutMs: 15000 }).catch(() => {})
      const raw = await readFileText(assignment, '/content/probe_status.json').catch(() => null)
      if (!raw) continue
      const parsed = JSON.parse(raw)
      summary.remoteStatus = parsed
      if (parsed.stage !== lastStage) {
        lastStage = parsed.stage
        console.log(`[${new Date().toLocaleTimeString()}] stage=${parsed.stage}`)
      }
      if (parsed.stage === 'done' || parsed.stage === 'done_partial' || parsed.stage === 'error') break
    }

    const remoteLog = await readFileText(assignment, '/content/probe.log').catch(() => '')
    await writeFile(join(out, 'probe.log'), remoteLog, 'utf8')

    if (summary.remoteStatus?.stage === 'done' || summary.remoteStatus?.stage === 'done_partial') {
      const shapeBytes = await downloadBinaryFile(assignment, '/content/shape.glb').catch(() => null)
      if (shapeBytes) {
        await writeFile(join(out, 'shape.glb'), shapeBytes)
        summary.shapeInspection = inspectGlb(shapeBytes)
      }
      if (summary.remoteStatus?.stage === 'done') {
        const texturedBytes = await downloadBinaryFile(assignment, '/content/textured.glb')
        await writeFile(join(out, 'textured.glb'), texturedBytes)
        summary.inspection = inspectGlb(texturedBytes)
        console.log('Downloaded textured.glb:', texturedBytes.length, 'bytes, inspect:', JSON.stringify(summary.inspection))
      } else {
        console.log('Stage 1 + SHA-256 complete; Stage 2 partial:', summary.remoteStatus?.stage2?.error)
      }
    } else {
      throw new Error(summary.remoteStatus?.error || `Probe did not finish (stage=${summary.remoteStatus?.stage})`)
    }
  } catch (error) {
    summary.error = error.message
    console.error('PROBE FAILED:', error.message)
    process.exitCode = 1
  } finally {
    if (keepAliveTimer) clearInterval(keepAliveTimer)
    if (socket) socket.close()
    if (assignment) {
      const freshToken = await accessToken({ log }).catch(() => token)
      await unassign({ token: freshToken, endpoint: assignment.endpoint, log }).catch((e) => console.error('unassign err:', e.message))
      console.log('Colab instance unassigned.')
    }
    const afterToken = await accessToken({ log }).catch(() => token)
    const ccuAfter = await ccuInfo(afterToken).catch(() => null)
    summary.ccuAfter = ccuAfter?.currentBalance ?? null
    summary.finishedAt = new Date().toISOString()
    await writeFile(join(out, 'report.json'), JSON.stringify(summary, null, 2), 'utf8')
    console.log('Report saved:', out, 'CCU after:', summary.ccuAfter)
  }
}

main()
