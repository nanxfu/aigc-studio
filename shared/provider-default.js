/**
 * 首启默认算力来源解析（纯函数，前后端共用单源）。
 *
 * 优先级：
 *  1. 用户显式保存的合法 provider → 'user_saved'
 *  2. 本地探测到可用独立 GPU（非核显，NVIDIA 或显存 >= 4096 MB）且支持本机引擎 → 'detected_dgpu'
 *  3. 本机 GPU 引擎/模型已就绪 → 'local_default'
 *  4. 探测已完成但无可用独立 GPU / 本机不支持，且 Colab 已授权或无本机条件 → 'no_dgpu_colab'
 *  5. 硬件探测尚未完成 → 回落 SETTINGS.defaultProvider（'local-gpu'），原因 'probe_pending'
 *
 * 绝不把 'kaggle' 当作默认首选。
 */

import { PROVIDER_IDS, SETTINGS } from './contract.js'

const MIN_DGPU_VRAM_MB = 4096

function hasUsableDiscreteGpu(hardware) {
  if (!hardware || typeof hardware !== 'object') return false
  const gpu = hardware.primaryGpu || hardware.gpu || null
  if (!gpu || typeof gpu !== 'object') return false
  if (gpu.isIntegrated === true) return false
  const name = String(gpu.name || '')
  if (/llvmpipe|swiftshader|microsoft basic|parsec|virtual|rdp|vnc/i.test(name)) return false
  const isNvidia = gpu.vendor === 'nvidia' || /nvidia|geforce|rtx|quadro|tesla/i.test(name)
  const vramMb = Number(gpu.vramMb)
  if (Number.isFinite(vramMb) && vramMb > 0) {
    return vramMb >= MIN_DGPU_VRAM_MB && (isNvidia || gpu.vendor === 'amd' || gpu.vendor === 'intel')
  }
  return isNvidia
}

/**
 * @param {object} [input]
 * @param {string | null} [input.savedProvider] 用户显式保存的 provider（不含默认值）
 * @param {object | null} [input.hardware] hardwareProbe.getCached() 的结果
 * @param {boolean | null} [input.localGpuSupported] 本机平台是否支持 sd-server（win32 x64）
 * @param {boolean} [input.localGpuReady] 本机引擎或模型是否已就绪
 * @param {boolean} [input.colabAuthorized] Colab 是否已完成授权
 * @returns {{ provider: string, reason: 'user_saved' | 'detected_dgpu' | 'local_default' | 'no_dgpu_colab' | 'probe_pending' }}
 */
export function resolveDefaultProvider({
  savedProvider = null,
  hardware = null,
  localGpuSupported = null,
  localGpuReady = false,
  colabAuthorized = false,
} = {}) {
  const saved = typeof savedProvider === 'string' ? savedProvider.trim() : ''
  if (saved && PROVIDER_IDS.includes(saved)) {
    return { provider: saved, reason: 'user_saved' }
  }
  if (localGpuReady === true) {
    return { provider: 'local-gpu', reason: 'local_default' }
  }
  if (localGpuSupported === false) {
    return { provider: 'colab', reason: 'no_dgpu_colab' }
  }
  if (!hardware) {
    return { provider: SETTINGS.defaultProvider, reason: 'probe_pending' }
  }
  if (hasUsableDiscreteGpu(hardware)) {
    return { provider: 'local-gpu', reason: 'detected_dgpu' }
  }
  void colabAuthorized
  return { provider: 'colab', reason: 'no_dgpu_colab' }
}
