import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const STUDIO_DIR = resolve(ROOT, 'web/studio')

/**
 * 逐条解析 import：子句里不可能出现引号，因此「无引号」把匹配限制在单条语句内，
 * 不会跨到下一条 import 上。
 */
const IMPORT_RE =
  /\bimport\s+(?:type\s+)?([^'"]*?)\s+from\s+'((?:\.\.\/)+api(?:\/[A-Za-z]+)?(?:\.js|\.ts)?)'/g

/**
 * 永久豁免：这些文件拿到的只有 URL 字符串或 Response 流，没有业务 JSON。
 * 判定标准只有一条——读 `result.ok` 之外的业务字段，就必须迁到 `web/query/`。
 */
const TRANSPORT_ALLOWLIST: Record<string, string> = {
  'web/studio/CompletedWorksNotice.jsx': 'routePath：拼 <a href> 的客户端路径',
  'web/studio/QueuePopover.jsx': 'routePath：拼 <a href> 的客户端路径',
  'web/studio/rail/poseCatalog.js': 'apiUrl / resourceFetch：姿势缩略图地址与 blob 流',
  'web/studio/rail/PoseSection.jsx': 'resourceFetch：深度图 blob 流',
  'web/studio/workshop/Workshop.jsx': 'resourceFetch：工坊产物流（其余调用见待迁清单）',
  'web/studio/workshop/WorkshopStage.jsx': 'resourceFetch：预览 SVG / 图片文本流',
  'web/studio/workshop/workshopState.js': 'routePath：拼产物 <a href>（其余见待迁清单）',
  'web/studio/stage/OutpaintEditor.jsx': 'apiUrl / resourceFetch：画布底图 blob',
  'web/studio/stage/Mesh3DViewer.jsx': 'resourceFetch：GLB 二进制与 mesh3dPreview 流式预览',
  'web/studio/stage/Spatial3DGSViewer.jsx': 'resourceFetch：SPZ/PLY 二进制与 3DGS 预览流',
  'web/studio/hooks/useChatThread.js': 'streamAgentChat：SSE 原生流（其余读写已经迁走）',
}

// 传输 / 类型原语：URL 拼装、二进制流、SSE 原生流、异常类型。
// 它们不承载业务 JSON，包进 Query 只会多一层没有订阅者的壳。
const TRANSPORT_NAMES = new Set([
  'routePath',
  'apiUrl',
  'resourceFetch',
  'streamAgentChat',
  'ApiError',
])

/**
 * 尚未迁移的资源函数导入，按批次递减。
 *
 * 一个文件可以同时在 TRANSPORT_ALLOWLIST 与 PENDING 里：前者说明它的传输原语是
 * 合法豁免，后者说明它还有真正的业务读要迁。Batch 3 收官时这份表必须为空。
 */
const PENDING: Record<string, string> = {}

interface Hit {
  file: string
  specifier: string
  names: string[]
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(js|jsx|ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

function apiImports(): Hit[] {
  const hits: Hit[] = []
  for (const full of walk(STUDIO_DIR)) {
    const source = readFileSync(full, 'utf8')
    for (const match of source.matchAll(IMPORT_RE)) {
      const clause = match[1] ?? ''
      if (!clause.includes('{')) continue
      const names = clause
        .slice(clause.indexOf('{') + 1, clause.lastIndexOf('}'))
        .split(',')
        .map((part) => part.replace(/\btype\b/g, '').trim())
        .map((part) => part.split(/\s+as\s+/)[0]?.trim() ?? '')
        .filter(Boolean)
      hits.push({
        file: relative(ROOT, full).replace(/\\/g, '/'),
        specifier: match[2] ?? '',
        names,
      })
    }
  }
  return hits
}

describe('web/api boundaries', () => {
  it('has finished the migration: no pending call sites remain', () => {
    // 收官断言：Batch 3 结束时台账必须为空。新增直调请先迁到 web/query，
    // 而不是往这里加名字——这张表只允许在迁移过程中短暂存在。
    expect(Object.keys(PENDING)).toEqual([])
  })

  it('imports only transport primitives where explicitly allowlisted', () => {
    const offenders = apiImports()
      .filter((hit) => TRANSPORT_ALLOWLIST[hit.file])
      .filter((hit) => !PENDING[hit.file])
      .filter((hit) => hit.names.some((name) => !TRANSPORT_NAMES.has(name)))
      .map((hit) => `${hit.file} → ${hit.names.join(', ')}`)
    // 豁免文件里出现资源函数（一次读多个字段）就说明它已经越界，应迁到 web/query。
    expect(offenders).toEqual([])
  })

  it('leaves no resource-function imports outside the pending ledger', () => {
    const offenders = apiImports()
      .filter((hit) => hit.names.some((name) => !TRANSPORT_NAMES.has(name)))
      .map((hit) => hit.file)
      .filter((file, index, list) => list.indexOf(file) === index)
      .filter((file) => !PENDING[file])
    // 新出现的直调必须先登记批次，否则当场红：防止绕过 Query 的新代码悄悄进树。
    expect(offenders).toEqual([])
  })

  it('keeps the pending ledger honest', () => {
    const files = new Set(apiImports().map((hit) => hit.file))
    const stale: string[] = []
    for (const [file, note] of Object.entries(PENDING)) {
      if (note.length <= 4) stale.push(`${file} · 理由过短`)
      if (!statSync(resolve(ROOT, file)).isFile()) stale.push(`${file} · 文件不存在`)
      // 迁移完成的条目必须同步删掉，否则台账会长期撒谎。
      if (!files.has(file)) stale.push(`${file} · 已无 web/api 导入，请从台账删除`)
    }
    expect(stale).toEqual([])
    for (const file of Object.keys(TRANSPORT_ALLOWLIST)) {
      expect(statSync(resolve(ROOT, file)).isFile()).toBe(true)
    }
  })
})
