/**
 * 自定义 LoRA 配方（Recipe / Stack）本机持久化存储。
 *
 * 落盘路径：`<appData>/lora-recipes.json`（跨工作区共享常用风格配方，原子 rename 写入）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { MAX_RECIPES, normalizeLoraRecipe } from '../../shared/lora-recipes.js'

const FILENAME = 'lora-recipes.json'

function readList(filePath) {
  if (!filePath || !existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const rawItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.recipes) ? parsed.recipes : []
    const valid = []
    for (const item of rawItems) {
      const norm = normalizeLoraRecipe(item)
      if (norm.ok) valid.push(norm.value)
    }
    return valid
  } catch {
    return []
  }
}

function writeList(filePath, recipes) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, recipes }, null, 2), 'utf8')
  renameSync(tmp, filePath)
}

/**
 * @param {{ root?: string | (() => string) }} [options]
 */
export function createLoraRecipeStore({ root } = {}) {
  const fileOf = () => {
    const base = typeof root === 'function' ? root() : root
    return typeof base === 'string' && base.trim() ? join(base.trim(), FILENAME) : ''
  }

  function list() {
    const file = fileOf()
    if (!file) return []
    return readList(file).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  function save(raw) {
    const file = fileOf()
    if (!file) return { ok: false, message: '未配置应用数据目录，无法保存配方' }
    const norm = normalizeLoraRecipe({ ...raw, updatedAt: new Date().toISOString() })
    if (!norm.ok) return norm
    const current = readList(file)
    const idx = current.findIndex((item) => item.id === norm.value.id)
    if (idx >= 0) {
      current[idx] = norm.value
    } else {
      if (current.length >= MAX_RECIPES) {
        return { ok: false, message: `最多只能保存 ${MAX_RECIPES} 条自定义配方` }
      }
      current.unshift(norm.value)
    }
    writeList(file, current)
    return { ok: true, recipe: norm.value, recipes: list() }
  }

  function remove(id) {
    const file = fileOf()
    if (!file) return { ok: false, message: '未配置应用数据目录' }
    const target = typeof id === 'string' ? id.trim() : ''
    if (!target) return { ok: false, message: '缺少配方 ID' }
    const current = readList(file)
    const next = current.filter((item) => item.id !== target)
    if (next.length === current.length) return { ok: false, message: '配方不存在' }
    writeList(file, next)
    return { ok: true, removed: target, recipes: list() }
  }

  return { list, save, remove }
}
