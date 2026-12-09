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
  'web/studio/hooks/useChatThread.js': 'streamAgentChat：SSE 原生流（其余读写已经迁走）',
}

const TRANSPORT_NAMES = new Set(['routePath', 'apiUrl', 'resourceFetch'])

/**
 * 尚未迁移的资源函数导入，按批次递减。
 *
 * 一个文件可以同时在 TRANSPORT_ALLOWLIST 与 PENDING 里：前者说明它的传输原语是
 * 合法豁免，后者说明它还有真正的业务读要迁。Batch 3 收官时这份表必须为空。
 */
const PENDING: Record<string, string> = {
  // Batch 2 —— 模型清单 / 本机 GPU / 资产工坊与 3D
  'web/studio/ModelCardPicker.jsx': 'Batch 2 · refreshImageModels',
  'web/studio/gallery/BatchWorkshopMenu.jsx': 'Batch 2 · 批量工坊算子 + zip 导出',
  'web/studio/hooks/useStudioForm.js': 'Batch 2 · previewRuntimePlan',
  'web/studio/hooks/useStudioSessionPrep.ts': 'Batch 2 · fetchLocalHardware',
  'web/studio/hooks/useStudioWorkshopActions.ts': 'Batch 2 · submitGenerate / submitWorkshopOp',
  'web/studio/settings/LocalModelStorageField.jsx': 'Batch 2 · 本机模型目录',
  'web/studio/settings/SettingsLocalModelsSection.jsx': 'Batch 2 · 本机模型清单',
  'web/studio/workshop/useWorkshopExport.js': 'Batch 2 · saveWorkshopAsset',
  'web/studio/workshop/useWorkshopPerception.js': 'Batch 2 · 工坊视觉感知',
  // 说明：SettingsDrawer / StyleSection / SemanticTagsCard / Onboarding 只余本机模型下载等
  // Batch 2 项以及在 Batch 3 统一收口的生成入口。
  'web/studio/SettingsDrawer.jsx': 'Batch 2 · 本机 GPU 配置与硬件探测',
  'web/studio/rail/StyleSection.jsx': 'Batch 2 · LoRA 导入 / 检视写操作',
  'web/studio/settings/SemanticTagsCard.jsx': 'Batch 2 · 本机模型下载与删除',
  'web/studio/onboarding/Onboarding.jsx': 'Batch 2 · 本机模型下载',
  // Batch 3 —— 算力鉴权、生成队列与 Chat
  'web/studio/chat/ChatComposer.jsx': 'Batch 3 · searchTagsRequest',
  'web/studio/hooks/useImageTool.js': 'Batch 3 · submitGenerate / saveLocalUpscale',
  'web/studio/hooks/useKaggleLogin.js': 'Batch 3 · 登录轮询状态机',
  'web/studio/hooks/usePromptRefine.js': 'Batch 3 · enhancePromptRequest',
  'web/studio/hooks/usePromptTags.js': 'Batch 3 · 标签检索 / 预算',
  'web/studio/hooks/useProviderSelection.js': 'Batch 3 · saveSettings 串行化',
  'web/studio/hooks/useReferenceSlot.js': 'Batch 3 · importImageFile',
  'web/studio/hooks/useSessionControl.js': 'Batch 3 · 会话启停与队列控制',
  'web/studio/hooks/useStudioGenerate.ts': 'Batch 3 · submitGenerate',
  'web/studio/hooks/useUpdate.js': 'Batch 3 · unwrapApi 边界归位',
  'web/studio/hooks/useWorkLibrary.js': 'Batch 3 · zip 导出',
  'web/studio/stage/Mesh3DViewer.jsx': 'Batch 2 · importImageFile / optimizeMesh3dWork',
  'web/studio/workshop/Workshop.jsx': 'Batch 2 · importImageFile / vectorizeWorkshopImage',
  'web/studio/hooks/useChatThread.js': 'Batch 3 · chat 历史读写（SSE 流另行豁免）',
}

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
    for (const [file, note] of Object.entries(PENDING)) {
      expect(note.length).toBeGreaterThan(4)
      expect(statSync(resolve(ROOT, file)).isFile()).toBe(true)
      // 迁移完成的条目必须同步删掉，否则台账会长期撒谎。
      expect(files.has(file)).toBe(true)
    }
    for (const file of Object.keys(TRANSPORT_ALLOWLIST)) {
      expect(statSync(resolve(ROOT, file)).isFile()).toBe(true)
    }
  })
})
