/**
 * L1 提示词智能路由：联想 / 质检 / 词库状态。
 *
 * 三条路由都只读内存词库，不联网、不占 GPU；客户端在词库未就绪时自动隐藏联想与质检，
 * 因此这里失败只会让功能降级，不会阻塞出图。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendJson } from '../http.js'
import { readAffinity as readPresetAffinity } from '../prompt-engine/affinity.js'
import {
  analyzeTagPrompt,
  clipBudgetFor,
  lexiconStatus,
  lintTagPrompt,
  searchTagCandidates,
} from '../prompt-engine/lexicon.js'
import { getSemanticEngine, selectSemanticProfile } from '../prompt-engine/semantic.js'
import { resolveWildcardDirs } from '../prompt-engine/wildcards.js'
import { parseQuery, readBodyOr, toInt } from '../route-kit.js'

/** 读取 `activeLoras`：只保留渲染层需要的字段，非法项直接丢弃。 */
function readLoras(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name.slice(0, 120) : '',
      triggers: Array.isArray(item.triggers)
        ? item.triggers.filter((t) => typeof t === 'string' && t.trim()).slice(0, 8)
        : [],
      weight: Number.isFinite(Number(item.weight)) ? Number(item.weight) : undefined,
      weightRange:
        item.weightRange && typeof item.weightRange === 'object'
          ? {
              min: Number(item.weightRange.min),
              max: Number(item.weightRange.max),
            }
          : undefined,
      conflicts: Array.isArray(item.conflicts)
        ? item.conflicts.filter((t) => typeof t === 'string' && t.trim()).slice(0, 12)
        : undefined,
      kind: typeof item.kind === 'string' ? item.kind : undefined,
    }))
}

/** L3 亲和度：只保留强响应分与弱响应词，数值越界直接丢弃。 */
function readAffinity(value) {
  if (!value || typeof value !== 'object') return null
  const strong = {}
  if (value.strong && typeof value.strong === 'object') {
    for (const [tag, score] of Object.entries(value.strong).slice(0, 4000)) {
      const number = Number(score)
      if (typeof tag === 'string' && Number.isFinite(number))
        strong[tag] = Math.min(1, Math.max(0, number))
    }
  }
  const weak = Array.isArray(value.weak)
    ? value.weak.filter((tag) => typeof tag === 'string' && tag.trim()).slice(0, 2000)
    : []
  if (Object.keys(strong).length === 0 && weak.length === 0) return null
  return { strong, weak }
}

export function createTagRoutes({ ctx, log, modelsDir, semanticEngine, wildcardsDirs } = {}) {
  // 测试可注入临时 models / wildcards 目录与语义引擎；生产用工作区 `.aigc-studio/wildcards` 与 `wildcards/`。
  const buildDeps = () => {
    const deps = {}
    if (typeof modelsDir === 'string' && modelsDir) deps.modelsDir = modelsDir
    if (semanticEngine) deps.semanticEngine = semanticEngine
    const resolvedWildcards = Array.isArray(wildcardsDirs)
      ? resolveWildcardDirs(null, wildcardsDirs)
      : ctx
        ? resolveWildcardDirs(ctx)
        : resolveWildcardDirs(null)
    if (resolvedWildcards.length > 0) deps.wildcardsDirs = resolvedWildcards
    return deps
  }
  return [
    {
      name: 'tags-search',
      path: ROUTES.tagsSearch.path,
      method: ROUTES.tagsSearch.method,
      async handler(req, res) {
        const query = parseQuery(req, log)
        const allQ = query.getAll('q')
        const candidates = allQ.length > 0 ? allQ.slice(0, 6) : ['']
        const result = await searchTagCandidates(
          {
            q: candidates[0] ?? '',
            candidates,
            limit: toInt(query.get('limit'), 12, 1, 50),
            style: query.get('style') ?? '',
            presetId: query.get('presetId') ?? '',
            mediaMode: query.get('mediaMode') ?? '',
          },
          buildDeps(),
        )
        sendJson(res, 200, {
          ok: true,
          items: result.items,
          matchedIndex: result.matchedIndex,
          matchedQuery: result.matchedQuery,
        })
      },
    },
    {
      name: 'tags-lint',
      path: ROUTES.tagsLint.path,
      method: ROUTES.tagsLint.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        const issues = await lintTagPrompt(
          {
            text: typeof body?.text === 'string' ? body.text.slice(0, 4000) : '',
            style: typeof body?.style === 'string' ? body.style : '',
            mediaMode: typeof body?.mediaMode === 'string' ? body.mediaMode : '',
            family: typeof body?.family === 'string' ? body.family : '',
            presetId: typeof body?.presetId === 'string' ? body.presetId : '',
            activeLoras: readLoras(body?.activeLoras),
            affinity: readAffinity(body?.affinity),
          },
          buildDeps(),
        )
        sendJson(res, 200, { ok: true, issues })
      },
    },
    {
      name: 'tags-analyze',
      path: ROUTES.tagsAnalyze.path,
      method: ROUTES.tagsAnalyze.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        const result = await analyzeTagPrompt(
          {
            text: typeof body?.text === 'string' ? body.text.slice(0, 16000) : '',
            style: typeof body?.style === 'string' ? body.style : '',
            mediaMode: typeof body?.mediaMode === 'string' ? body.mediaMode : '',
            family: typeof body?.family === 'string' ? body.family : '',
            presetId: typeof body?.presetId === 'string' ? body.presetId : '',
            activeLoras: readLoras(body?.activeLoras),
            affinity: readAffinity(body?.affinity),
          },
          buildDeps(),
        )
        sendJson(res, 200, { ok: true, ...result })
      },
    },
    {
      name: 'tags-affinity',
      path: ROUTES.tagsAffinity.path,
      method: ROUTES.tagsAffinity.method,
      async handler(req, res) {
        const query = parseQuery(req, log)
        const presetId = query.get('presetId') ?? ''
        const affinity = readPresetAffinity(presetId, buildDeps())
        sendJson(res, 200, {
          ok: true,
          enabled: Boolean(affinity),
          affinity,
        })
      },
    },
    {
      name: 'tags-budget',
      path: ROUTES.tagsBudget.path,
      method: ROUTES.tagsBudget.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        const result = clipBudgetFor({
          text: typeof body?.text === 'string' ? body.text.slice(0, 4000) : '',
          // 只有 SDXL 家族启用 75-token 分块提示。
          family: typeof body?.family === 'string' ? body.family : '',
        })
        sendJson(res, 200, { ok: true, ...result })
      },
    },
    {
      name: 'tags-status',
      path: ROUTES.tagsStatus.path,
      method: ROUTES.tagsStatus.method,
      async handler(_req, res) {
        sendJson(res, 200, { ok: true, status: await lexiconStatus(buildDeps()) })
      },
    },
    {
      name: 'tags-semantic',
      path: ROUTES.tagsSemantic.path,
      method: ROUTES.tagsSemantic.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        const action = typeof body?.action === 'string' ? body.action.trim() : 'status'
        const deps = buildDeps()
        let engine = deps.semanticEngine || getSemanticEngine()
        if (action === 'select') {
          const profileId = typeof body?.profile === 'string' ? body.profile.trim() : ''
          if (deps.semanticEngine) {
            // 测试引擎 / 显式注入引擎走实例级切换，不能悄悄退回默认单例。
            const switched = await deps.semanticEngine.setProfile?.(profileId)
            if (switched === false) {
              sendJson(res, 400, { ok: false, error: 'unknown_profile' })
              return
            }
            sendJson(res, 200, { ok: true, semantic: engine.status() })
            return
          }
          const switched = await selectSemanticProfile(profileId)
          if (!switched) {
            sendJson(res, 400, { ok: false, error: 'unknown_profile' })
            return
          }
          engine = switched
        } else if (action === 'gpu') {
          await engine.setGpuAccel?.(Boolean(body?.enabled))
        } else if (action === 'download') {
          void engine.startBackgroundDownload().catch(() => {})
        } else if (action === 'pause') {
          engine.pause('manual_pause')
        } else if (action === 'resume') {
          void engine.resume().catch(() => {})
        } else if (action === 'clear') {
          await engine.clear()
        } else if (action !== 'status') {
          sendJson(res, 400, { ok: false, error: 'unknown_action' })
          return
        }
        sendJson(res, 200, { ok: true, semantic: engine.status() })
      },
    },
  ]
}
