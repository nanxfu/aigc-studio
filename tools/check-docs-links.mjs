#!/usr/bin/env node
/**
 * 零依赖文档相对链接校验器：检查核心文档与工具说明中的本地相对链接是否存在断链。
 * 用法：node tools/check-docs-links.mjs
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const TARGET_FILES = [
  'README.md',
  'README.en.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'docs/README.md',
  'docs/PRODUCT.md',
  'docs/ARCHITECTURE.md',
  'docs/TROUBLESHOOTING.md',
  'docs/archive/README.md',
]

// 自动纳入 tools/*/README.md
const toolsDir = join(ROOT, 'tools')
for (const entry of readdirSync(toolsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const readme = join('tools', entry.name, 'README.md')
  if (existsSync(join(ROOT, readme))) TARGET_FILES.push(readme)
}

const LINK_RE = /\[[^\]]*\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g
const broken = []

for (const relPath of TARGET_FILES) {
  const absPath = join(ROOT, relPath)
  if (!existsSync(absPath)) continue
  const text = readFileSync(absPath, 'utf8')
  const baseDir = dirname(absPath)
  for (const match of text.matchAll(LINK_RE)) {
    const target = match[1]
    if (/^(https?:|mailto:|#)/i.test(target)) continue
    const resolved = resolve(baseDir, target)
    if (!existsSync(resolved)) {
      broken.push({ file: relPath, target })
    }
  }
}

if (broken.length > 0) {
  console.error(`发现 ${broken.length} 处文档断链：`)
  for (const item of broken) {
    console.error(`  - ${item.file} -> ${item.target}`)
  }
  process.exit(1)
}

console.log(`文档链接检查通过：已校验 ${TARGET_FILES.length} 份核心与工具文档，0 处断链。`)
