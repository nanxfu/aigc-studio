import { styleLoraById } from '../../shared/game-styles.js'

/**
 * 作品元数据里的 LoRA → 简短、可读的显示名。
 *
 * 这里故意只读取已经落盘的 params.lora：舞台切换左栏后，历史作品仍然显示
 * 本次真正挂载的 LoRA，而不是当前表单里的草稿。
 */
export function loraDisplayNameOf(t, lora) {
  if (!lora || typeof lora !== 'object') return ''
  const id = typeof lora.id === 'string' ? lora.id.trim() : ''
  if (!id || id === 'none') return ''

  const builtin = styleLoraById(id)
  if (builtin) {
    const translated = typeof t === 'function' ? t(`studio.style.preset.${id}`) : ''
    return translated && translated !== `studio.style.preset.${id}` ? translated : id
  }

  const name = typeof lora.name === 'string' ? lora.name.trim() : ''
  if (name) return name
  const weight = typeof lora.weight === 'string' ? lora.weight.trim() : ''
  if (weight) return weight
  const repo = typeof lora.repo === 'string' ? lora.repo.trim() : ''
  if (repo) return repo
  return id
}

/** LoRA 名称 + 实际挂载强度，供舞台与画廊共用同一口径。 */
export function loraMetaTextOf(t, lora) {
  const name = loraDisplayNameOf(t, lora)
  if (!name) return ''
  const scale = Number(lora?.scale)
  return Number.isFinite(scale) ? `${name} ×${scale}` : name
}
