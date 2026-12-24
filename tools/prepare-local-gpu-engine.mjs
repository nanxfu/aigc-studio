import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { prepareLocalGpuEngine } from '../server/local-gpu/engine.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const cache = join(root, '.tmp', 'local-gpu')

export async function prepareEngine(destination) {
  await prepareLocalGpuEngine(destination)
}

export default async function afterPack(context) {
  // 确保 extraResources 目录始终存在，避免纯离线或跳过内置模型下载的构建直接报错；
  // 正式打包传入 AIGC_STUDIO_BUNDLE_MODELS=1 或预先执行 tools/prepare-builtin-models.mjs。
  await mkdir(join(context.packager.projectDir, '.tmp', 'builtin-models'), { recursive: true })
  if (context.electronPlatformName !== 'win32') return
  const { Arch } = await import('builder-util')
  if (context.arch !== Arch.x64) return
  await prepareEngine(join(context.packager.projectDir, '.tmp', 'local-gpu', 'engine'))
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const destination = join(cache, 'engine')
  await prepareEngine(destination)
  console.log(`Local GPU engine ready: ${destination}`)
}
