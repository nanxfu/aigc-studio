// Synthetic geometry fixture for viewer QA; no inference or model weights involved.
import { TorusKnotGeometry } from 'three'

// 1×1 不透明 PNG（嵌入 PBR GLB 夹具，验证 Three.js 纹理采样与通道拆解，无外部资源）。
const PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export function mesh3dFixture({ withPbrTextures = false } = {}) {
  const geometry = new TorusKnotGeometry(1, 0.28, 96, 12)
  const positions = geometry.getAttribute('position').array
  const normals = geometry.getAttribute('normal').array
  const uvs = geometry.getAttribute('uv').array
  const indices = geometry.getIndex().array
  const chunks = [positions, normals, indices].map((array) => Buffer.from(array.buffer, array.byteOffset, array.byteLength))
  if (withPbrTextures) {
    chunks.push(Buffer.from(uvs.buffer, uvs.byteOffset, uvs.byteLength))
  }
  const binary = Buffer.concat(chunks)
  const attributes = { POSITION: 0, NORMAL: 1, ...(withPbrTextures ? { TEXCOORD_0: 3 } : {}) }
  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: chunks[0].length, target: 34962 },
    { buffer: 0, byteOffset: chunks[0].length, byteLength: chunks[1].length, target: 34962 },
    { buffer: 0, byteOffset: chunks[0].length + chunks[1].length, byteLength: chunks[2].length, target: 34963 },
  ]
  const accessors = [
    { bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3', min: [-2, -2, -2], max: [2, 2, 2] },
    { bufferView: 1, componentType: 5126, count: normals.length / 3, type: 'VEC3' },
    { bufferView: 2, componentType: indices.BYTES_PER_ELEMENT === 2 ? 5123 : 5125, count: indices.length, type: 'SCALAR' },
  ]
  if (withPbrTextures) {
    bufferViews.push({
      buffer: 0,
      byteOffset: chunks[0].length + chunks[1].length + chunks[2].length,
      byteLength: chunks[3].length,
      target: 34962,
    })
    accessors.push({ bufferView: 3, componentType: 5126, count: uvs.length / 2, type: 'VEC2' })
  }
  const pbrMaterial = withPbrTextures
    ? {
        pbrMetallicRoughness: {
          baseColorFactor: [0.85, 0.72, 0.55, 1],
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 0 },
          metallicFactor: 0.65,
          roughnessFactor: 0.4,
        },
      }
    : { pbrMetallicRoughness: { baseColorFactor: [0.58, 0.58, 0.61, 1], metallicFactor: 0.15, roughnessFactor: 0.5 } }
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0', generator: 'AIGC Studio synthetic preview fixture' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes, indices: 2, material: 0 }] }],
    materials: [pbrMaterial],
    ...(withPbrTextures ? {
      textures: [{ source: 0 }],
      images: [{ uri: `data:image/png;base64,${PIXEL_PNG_B64}` }],
    } : {}),
    buffers: [{ byteLength: binary.length }],
    bufferViews,
    accessors,
  }))
  const padded = (bytes, fill) => Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4, fill)])
  const jsonChunk = padded(json, 32), binaryChunk = padded(binary, 0)
  const header = Buffer.alloc(12)
  header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + jsonChunk.length + binaryChunk.length, 8)
  const chunk = (bytes, type) => { const head = Buffer.alloc(8); head.writeUInt32LE(bytes.length); head.writeUInt32LE(type, 4); return Buffer.concat([head, bytes]) }
  geometry.dispose()
  return Buffer.concat([header, chunk(jsonChunk, 0x4e4f534a), chunk(binaryChunk, 0x004e4942)])
}
