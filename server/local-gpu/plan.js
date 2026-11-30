import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { LOCAL_GPU_ENGINE_MARKER, localGpuEngineOf } from '../../shared/local-gpu-assets.js'
import { validAsset } from './assets.js'

// Hash large immutable files once per filesystem identity, not once per image.
const verified = new Map()
export async function verifiedLocalAsset(path, file) {
  if (!path) return false
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size !== file.bytes) return false
  const cacheKey = JSON.stringify([path, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, file.sha256])
  if (!verified.has(cacheKey)) {
    if (!await validAsset(path, file)) return false
    if (verified.size > 128) verified.clear()
    verified.set(cacheKey, true)
  }
  return true
}

export async function verifyLocalRuntimePlan(binding, config, model) {
  const reject = message => { throw Object.assign(new Error(message), { code: 'invalid_request' }) }
  if (binding.runtime.engine !== 'sd-cpp' || !binding.runtime.backends.includes(config.engineBackend)) reject('执行方案与本机引擎后端不一致')
  if (!localGpuEngineOf(config.engineBackend).url.includes(`/${binding.runtime.version}/`)) reject('执行方案引擎修订未包含在当前安装包中')
  if (binding.runtime.options.splitDiffusion !== Boolean(model?.splitDiffusion || model?.llmPath || model?.clipLPath || model?.t5xxlPath)) reject('本机组件加载方式与执行方案不一致')
  const marker = await readFile(join(dirname(config.serverPath), LOCAL_GPU_ENGINE_MARKER), 'utf8').catch(() => '')
  if (marker.trim() !== localGpuEngineOf(config.engineBackend).sha256) reject('本机引擎版本未通过方案校验，请先准备当前引擎')
  if (config.extraArgs?.length) reject('固定执行方案暂不支持额外本机引擎参数，请移除 extraArgs 后重试')
  for (const component of binding.components) {
    const key = component.asset.key
    const file = binding.files.find(item => item.key === key)
    const path = model?.[key]
    if (!file || !path) reject(`执行方案缺少本机组件 ${key}`)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile() || info.size !== file.bytes) reject(`本机组件 ${key} 与执行方案不一致，请重新准备模型`)
    if (!await verifiedLocalAsset(path, file)) reject(`本机组件 ${key} 哈希校验失败，请重新准备模型`)
  }
}
