#!/usr/bin/env node
/**
 * 模型资产构建：models/*.json → shared/models.generated.js
 *
 * 规则（见 docs/MODEL_ASSET_SPEC.md）：
 *   - models/*.json 是模型定义的唯一来源，单模型单文件、字段扁平；
 *   - 生成 shared/models.generated.js，contract.js 只做 re-export；
 *   - 生成结果不含时间戳，保证相同输入产出相同文件（git diff 只反映模型变化）。
 *
 * 用法：
 *   node tools/build-assets.mjs          生成 shared/models.generated.js
 *   node tools/build-assets.mjs --check  只校验生成文件是否与 models/ 同步
 *   node tools/build-assets.mjs --update-plan-lock  登记新方案/新修订（不允许覆盖旧摘要）
 */

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { LIMITS, PIPELINE_ACCEL_KEYS, PROVIDER_IDS, VIDEO, WORKSHOP } from '../shared/contract.js'
import { validateRuntimePlanModel, variantProfilesOf } from '../shared/runtime-plan-schema.js'
import { extendRuntimePlanLock, stampRuntimePlans } from './runtime-plan-digest.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MODELS_DIR = join(ROOT, 'models')

const GENERATED_REL = 'shared/models.generated.js'
const UI_GENERATED_REL = 'shared/models.ui.generated.js'
const LOCAL_GENERATED_REL = 'shared/models.local-gpu.generated.js'
const CONTRACT_GENERATED_REL = 'shared/models.contract.generated.js'
const PLAN_LOCK_REL = 'shared/runtime-plans.lock.json'

/** 每个模型文件必须存在的顶层字段。只做存在性检查，不搞字段白名单。 */
const REQUIRED_FIELDS = [
  'id',
  'order',
  'label',
  'family',
  'short',
  'description',
  'repo',
  'params',
  'license',
  'licenseKind',
  'gated',
  'gpus',
  'tier',
  'size',
  'sizeStep',
  'sizeRange',
  'steps',
  'cfg',
  'negativeHint',
  'promptStyle',
  'qualityPrefix',
  'sizeOptions',
  'runtime',
  'supportsNegative',
  'supportsReference',
  'pipeline',
  'measured',
]

/** measured 里允许出现的实测指标；缺失或 null 表示尚未实测。 */
const MEASURED_FIELDS = ['peakVramMb', 'loadSeconds', 'steadySeconds', 'downloadGb']

/**
 * 提示词配方：模型按什么口径理解提示词。`danbooru` 逗号标签、`natural` 自然语言段落、
 * `concise` 简短短语；`server/intent.js` 据此动态约束宿主模型整理出的英文提示词。
 */
const PROMPT_STYLES = ['danbooru', 'natural', 'concise']

function fail(message) {
  throw new Error(message)
}

function validateStepRange(where, range, defaultSteps) {
  if (range === undefined || range === null) return
  if (typeof range !== 'object' || Array.isArray(range))
    fail(`${where} 的 stepRange 必须是对象或 null`)
  const keys = ['min', 'max', 'step', 'fast', 'balanced', 'fine']
  for (const k of keys) {
    if (!Number.isFinite(range[k])) fail(`${where} 的 stepRange.${k} 必须是数字`)
  }
  if (
    !(
      range.step > 0 &&
      range.min <= range.fast &&
      range.fast <= range.balanced &&
      range.balanced <= range.fine &&
      range.fine <= range.max
    )
  ) {
    fail(`${where} 的 stepRange 数值序关系非法（需满足 step>0 且 min<=fast<=balanced<=fine<=max）`)
  }
  if (Number.isFinite(defaultSteps) && (defaultSteps < range.min || defaultSteps > range.max)) {
    fail(`${where} 的默认 steps=${defaultSteps} 超出 stepRange [${range.min}, ${range.max}]`)
  }
}

function validateCfgRange(where, range, defaultCfg) {
  if (range === undefined || range === null) return
  if (typeof range !== 'object' || Array.isArray(range))
    fail(`${where} 的 cfgRange 必须是对象或 null`)
  if (!Number.isFinite(range.min) || !Number.isFinite(range.max)) {
    fail(`${where} 的 cfgRange.min 与 cfgRange.max 必须是数字`)
  }
  if (!(range.min >= 0 && range.min <= range.max && range.max <= 20)) {
    fail(`${where} 的 cfgRange 范围非法（需满足 0 <= min <= max <= 20）`)
  }
  if (Number.isFinite(defaultCfg) && (defaultCfg < range.min || defaultCfg > range.max)) {
    fail(`${where} 的默认 cfg=${defaultCfg} 超出 cfgRange [${range.min}, ${range.max}]`)
  }
}

/** 本机 sd-cpp 共享目录（引擎、共享权重、预览 TAE）。 */
async function loadSharedSdCpp(modelsDir = MODELS_DIR) {
  const path = join(modelsDir, '_shared', 'sd-cpp.json')
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    fail(`无法读取 ${relative(ROOT, path)}：${error?.message ?? error}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail(`${relative(ROOT, path)} 必须是 JSON 对象`)
  if (raw.schemaVersion !== 1) fail(`${relative(ROOT, path)} 的 schemaVersion 必须为 1`)
  const engine = raw.engine
  if (!engine || typeof engine !== 'object') fail(`${relative(ROOT, path)} 缺少 engine`)
  for (const name of ['vulkan', 'cuda']) {
    const entry = engine[name]
    if (!entry || typeof entry !== 'object') fail(`${relative(ROOT, path)} 的 engine.${name} 缺失`)
    if (!/^[a-f0-9]{64}$/.test(String(entry.sha256))) {
      fail(`${relative(ROOT, path)} 的 engine.${name}.sha256 必须是 64 位小写十六进制`)
    }
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0)
      fail(`${relative(ROOT, path)} 的 engine.${name}.bytes 必须是正整数`)
  }
  const files = raw.files
  if (!files || typeof files !== 'object' || Array.isArray(files))
    fail(`${relative(ROOT, path)} 缺少 files`)
  for (const [id, file] of Object.entries(files)) {
    if (!id || !file || typeof file !== 'object')
      fail(`${relative(ROOT, path)} 的 files.${id} 必须是对象`)
    if (typeof file.file !== 'string' || !file.file.trim())
      fail(`${relative(ROOT, path)} 的 files.${id}.file 缺失`)
    if (!/^[a-f0-9]{64}$/.test(String(file.sha256)))
      fail(`${relative(ROOT, path)} 的 files.${id}.sha256 必须是 64 位小写十六进制`)
    if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0)
      fail(`${relative(ROOT, path)} 的 files.${id}.bytes 必须是正整数`)
    if (!/\/resolve\/[a-f0-9]{40}\//.test(String(file.url)))
      fail(`${relative(ROOT, path)} 的 files.${id}.url 必须是固定 revision 的 resolve URL`)
  }
  return { ...raw, files }
}

/** 把 models/<id>/backends/sd-cpp.json 的 ref 展开成完整文件记录；同时回填 bytes。 */
function expandSdCppAsset(where, asset, catalogFiles) {
  if (!asset || typeof asset !== 'object' || Array.isArray(asset)) fail(`${where} 必须是对象`)
  const files = []
  for (const [index, ref] of (asset.files ?? []).entries()) {
    const label = `${where}.files[${index}]`
    if (!ref || typeof ref !== 'object') fail(`${label} 必须是对象`)
    if (typeof ref.key !== 'string' || !ref.key.trim()) fail(`${label} 缺少 key`)
    if (typeof ref.ref !== 'string' || !ref.ref)
      fail(`${label} 缺少 ref（必须引用 models/_shared/sd-cpp.json）`)
    const file = catalogFiles[ref.ref]
    if (!file) fail(`${label} 引用了不存在或未登记的共享文件 ${ref.ref}`)
    files.push({
      key: ref.key,
      file: file.file,
      url: file.url,
      bytes: file.bytes,
      sha256: file.sha256,
    })
  }
  // 显式不可用（available: false，如暂无可靠 GGUF 转换）允许空文件表；其余必须至少一个权重。
  if (files.length === 0 && asset.available !== false)
    fail(`${where}.files 不能为空（不可用资产请显式写 available: false）`)
  return { ...asset, files, bytes: files.reduce((sum, file) => sum + file.bytes, 0) }
}

function buildSdCppAssets(where, local, catalogFiles, modelId) {
  const modelAssets = {}
  const variantAssets = {}
  if (!local) return { modelAssets, variantAssets }
  if (local.schemaVersion !== 1) fail(`${where}.schemaVersion 必须为 1`)
  if (local.default !== undefined) {
    const asset = expandSdCppAsset(`${where}.default`, local.default, catalogFiles)
    asset.id = modelId
    asset.label ??= modelId
    modelAssets[modelId] = asset
  }
  for (const [index, variant] of (local.variants ?? []).entries()) {
    const asset = expandSdCppAsset(`${where}.variants[${index}]`, variant, catalogFiles)
    if (typeof asset.variantId !== 'string' || !asset.variantId)
      fail(`${where}.variants[${index}].variantId 缺失`)
    asset.id = asset.variantId
    variantAssets[`${modelId}::${asset.variantId}`] = asset
  }
  return { modelAssets, variantAssets }
}

/**
 * 读取并校验可选的 `models/<id>/tag-affinity.json`（L3 词表雷达产物）。
 *
 * 规则与 `server/prompt-engine/affinity.js` 一致：presetId 必须等于目录名，
 * strong 为 tag → 0..1，weak 为字符串数组；缺失返回 null。
 */
async function readOptionalTagAffinity(dir, where, presetId) {
  const path = join(dir, 'tag-affinity.json')
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    fail(`无法读取 ${relative(ROOT, path)}：${error?.message ?? error}`)
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    fail(`${relative(ROOT, path)} 不是合法 JSON：${error?.message ?? error}`)
  }
  const label = relative(ROOT, path)
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(`${label} 必须是 JSON 对象`)
  if (data.presetId !== presetId)
    fail(`${label} 的 presetId（${data.presetId}）必须与目录名（${presetId}）一致`)
  if (data.probeMethod !== undefined && typeof data.probeMethod !== 'string') {
    fail(`${label} 的 probeMethod 必须是字符串`)
  }
  const strong = data.strong
  if (strong !== undefined) {
    if (!strong || typeof strong !== 'object' || Array.isArray(strong))
      fail(`${label} 的 strong 必须是对象`)
    const entries = Object.entries(strong)
    if (entries.length > 4000) fail(`${label} 的 strong 超过 4000 条`)
    for (const [tag, score] of entries) {
      if (!tag.trim()) fail(`${label} 的 strong 含空标签`)
      if (!Number.isFinite(score) || score < 0 || score > 1) {
        fail(`${label} 的 strong.${tag} 必须是 0..1 的数字`)
      }
    }
  }
  if (data.weak !== undefined) {
    if (!Array.isArray(data.weak)) fail(`${label} 的 weak 必须是数组`)
    if (data.weak.length > 2000) fail(`${label} 的 weak 超过 2000 条`)
    for (const tag of data.weak) {
      if (typeof tag !== 'string' || !tag.trim()) fail(`${label} 的 weak 只能包含非空字符串`)
    }
  }
  return data
}

/** 读取并校验 models/<id>/ 下的全部资产，按 order 排序返回。 */
export async function loadModels(modelsDir = MODELS_DIR) {
  let entries
  try {
    entries = await readdir(modelsDir, { withFileTypes: true })
  } catch (error) {
    fail(`无法读取 models 目录：${error?.message ?? error}`)
  }

  const shared = await loadSharedSdCpp(modelsDir)
  const catalogFiles = shared.files

  const dirs = entries
    .filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'),
    )
    .map((entry) => entry.name)
    .sort()
  if (dirs.length === 0) fail('models/ 下没有任何模型目录')

  const models = []
  const seenIds = new Set()
  const seenOrders = new Set()
  for (const dirName of dirs) {
    const dir = join(modelsDir, dirName)
    const specPath = join(dir, 'spec.json')
    const where = relative(ROOT, specPath)
    let model
    try {
      model = JSON.parse(await readFile(specPath, 'utf8'))
    } catch (error) {
      fail(`${where} 不是合法 JSON：${error?.message ?? error}`)
    }

    let diffusers = {}
    const diffusersPath = join(dir, 'backends', 'diffusers.json')
    try {
      diffusers = JSON.parse(await readFile(diffusersPath, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT')
        fail(`${relative(ROOT, diffusersPath)} 不是合法 JSON：${error?.message ?? error}`)
    }
    let local = null
    const localPath = join(dir, 'backends', 'sd-cpp.json')
    try {
      local = JSON.parse(await readFile(localPath, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT')
        fail(`${relative(ROOT, localPath)} 不是合法 JSON：${error?.message ?? error}`)
    }

    if (!model || typeof model !== 'object' || Array.isArray(model))
      fail(`${where} 必须是 JSON 对象`)
    if (!diffusers || typeof diffusers !== 'object' || Array.isArray(diffusers))
      fail(`${relative(ROOT, diffusersPath)} 必须是 JSON 对象`)
    if (local !== null && (!local || typeof local !== 'object' || Array.isArray(local)))
      fail(`${relative(ROOT, localPath)} 必须是 JSON 对象`)
    const sd = buildSdCppAssets(relative(ROOT, localPath), local, catalogFiles, model.id ?? dirName)
    model.sdCpp = {
      default: sd.modelAssets[model.id ?? dirName] ?? null,
      variants: sd.variantAssets,
    }
    model.sharedSdCpp = shared

    for (const field of REQUIRED_FIELDS) {
      if (field === 'pipeline') continue
      if (!(field in model)) fail(`${where} 缺少字段 ${field}`)
    }

    const expectedId = dirName
    if (model.id !== expectedId)
      fail(`${where} 的 id（${model.id}）必须与目录名（${expectedId}）一致`)
    if (seenIds.has(model.id)) fail(`模型 id 重复：${model.id}`)
    seenIds.add(model.id)

    if (!Number.isFinite(model.order)) fail(`${where} 的 order 必须是数字`)
    if (seenOrders.has(model.order))
      fail(`模型 order 重复：${model.order}（用于决定预设顺序，必须唯一）`)
    seenOrders.add(model.order)

    if (typeof model.family !== 'string' || !model.family.trim()) {
      fail(`${where} 的 family 必须是非空字符串（如 SDXL / FLUX）`)
    }
    if (typeof model.short !== 'string' || !model.short.trim()) {
      fail(`${where} 的 short 必须是非空字符串（触发器用的短名）`)
    }
    if (
      !model.description ||
      typeof model.description !== 'object' ||
      Array.isArray(model.description)
    ) {
      fail(`${where} 的 description 必须是 { zh, en } 对象`)
    }
    for (const lang of ['zh', 'en']) {
      if (typeof model.description[lang] !== 'string' || !model.description[lang].trim()) {
        fail(`${where} 的 description.${lang} 必须是非空字符串`)
      }
    }

    // L3 词表雷达（可选）：存在时必须与目录 id 对齐，且分数/标签合法。
    // 不把亲和度合并进 generated JS（每模型 50~150 KB 会撑爆前端包），
    // 只在预设上标记 `hasTagAffinity`，客户端按需走 /api/tags/affinity 读取。
    const affinity = await readOptionalTagAffinity(dir, where, model.id)
    model.hasTagAffinity = Boolean(affinity)

    if (model.runtime !== 'default') {
      fail(`${where} 的 runtime 目前只支持 "default"；特殊运行时模型等后续阶段再开放`)
    }
    if (
      !diffusers.pipeline ||
      typeof diffusers.pipeline !== 'object' ||
      Array.isArray(diffusers.pipeline)
    ) {
      fail(`${where} 缺少 backends/diffusers.json 的 pipeline`)
    }
    if (typeof diffusers.pipeline.loader !== 'string' || !diffusers.pipeline.loader) {
      fail(`${where} 的 pipeline.loader 必须是非空字符串`)
    }
    // 推理加速开关（阶段十五 Phase C1 脚手架）：可选对象，只允许契约登记过的布尔键；
    // 缺省（整块省略）表示全部关闭，远端代码路径必须与改造前逐字一致。
    // 未知键直接失败而不是静默忽略：开关名写错会让「以为开了、其实没开」的 A/B 数据失真。
    if (diffusers.pipeline.accel !== undefined) {
      const accel = diffusers.pipeline.accel
      if (!accel || typeof accel !== 'object' || Array.isArray(accel)) {
        fail(
          `${where} 的 pipeline.accel 必须是对象（允许的键：${PIPELINE_ACCEL_KEYS.join(' / ')}）`,
        )
      }
      const unknown = Object.keys(accel).filter((key) => !PIPELINE_ACCEL_KEYS.includes(key))
      if (unknown.length) {
        fail(
          `${where} 的 pipeline.accel 含未知键 ${unknown.join(', ')}` +
            `（允许的键：${PIPELINE_ACCEL_KEYS.join(' / ')}）`,
        )
      }
      for (const key of Object.keys(accel)) {
        if (typeof accel[key] !== 'boolean') fail(`${where} 的 pipeline.accel.${key} 必须是布尔值`)
      }
    }
    if (diffusers.variants !== undefined) {
      fail(
        `${where} 的顶层 variants 已废弃；请将展示、采样与兼容管线写入 backends/diffusers.json 的 runtimePlans[].presentation`,
      )
    }
    for (const field of [
      'pipeline',
      'runtimePlanSchemaVersion',
      'editions',
      'generationTiers',
      'runtimePlans',
      'runtimePolicy',
    ]) {
      if (diffusers[field] !== undefined) model[field] = diffusers[field]
    }
    if (!model.measured || typeof model.measured !== 'object' || Array.isArray(model.measured)) {
      fail(`${where} 的 measured 必须是对象（允许指标为 null，表示尚未实测）`)
    }
    for (const field of MEASURED_FIELDS) {
      const value = model.measured[field]
      if (value !== null && !Number.isFinite(value)) {
        fail(`${where} 的 measured.${field} 必须是数字或 null`)
      }
    }
    if (
      model.measured.downloadGb !== null &&
      model.pipeline.downloadGb !== undefined &&
      model.pipeline.downloadGb !== null &&
      model.measured.downloadGb !== model.pipeline.downloadGb
    ) {
      fail(
        `${where} 的 pipeline.downloadGb (${model.pipeline.downloadGb}) 与 measured.downloadGb (${model.measured.downloadGb}) 不一致`,
      )
    }
    validateRuntimePlanModel(model, {
      providerIds: PROVIDER_IDS,
      resolveLocalAsset: (presetId, variantId) => {
        if (presetId !== model.id) return null
        // 与 shared/local-gpu-assets.js 的键归一保持一致：auto / full / local-q4 都是默认底座别名。
        if (!variantId || ['auto', 'full', 'local-q4'].includes(variantId))
          return model.sdCpp.default
        return model.sdCpp.variants[`${model.id}::${variantId}`] ?? null
      },
    })
    if (!Array.isArray(model.sizeOptions) || model.sizeOptions.length === 0) {
      fail(`${where} 的 sizeOptions 必须是非空数组`)
    }
    if (![8, 16, 32].includes(model.sizeStep)) {
      fail(`${where} 的 sizeStep 只能是 8 / 16 / 32`)
    }
    const sizeRange = model.sizeRange
    if (!sizeRange || typeof sizeRange !== 'object' || Array.isArray(sizeRange)) {
      fail(`${where} 的 sizeRange 必须是对象`)
    }
    for (const key of ['min', 'max', 'maxPixels', 'step']) {
      if (!Number.isSafeInteger(sizeRange[key]) || sizeRange[key] <= 0) {
        fail(`${where} 的 sizeRange.${key} 必须是正整数`)
      }
    }
    if (sizeRange.min > sizeRange.max || sizeRange.step !== model.sizeStep) {
      fail(`${where} 的 sizeRange 必须满足 min <= max 且 step 与 sizeStep 一致`)
    }
    if (sizeRange.min % sizeRange.step !== 0 || sizeRange.max % sizeRange.step !== 0) {
      fail(`${where} 的 sizeRange.min/max 必须是 sizeRange.step 的整数倍`)
    }
    if (sizeRange.min * sizeRange.min > sizeRange.maxPixels) {
      fail(`${where} 的 sizeRange.maxPixels 不能小于 min²`)
    }
    if (
      model.recommendedMaxPixels !== undefined &&
      (!Number.isSafeInteger(model.recommendedMaxPixels) ||
        model.recommendedMaxPixels <= 0 ||
        model.recommendedMaxPixels > sizeRange.maxPixels)
    ) {
      fail(`${where} 的 recommendedMaxPixels 必须是 1..sizeRange.maxPixels 的整数`)
    }
    if (
      model.hiresFixMaxPixels !== undefined &&
      (!Number.isSafeInteger(model.hiresFixMaxPixels) ||
        model.hiresFixMaxPixels <= 0 ||
        model.hiresFixMaxPixels > LIMITS.size.maxPixels)
    ) {
      fail(`${where} 的 hiresFixMaxPixels 必须是 1..${LIMITS.size.maxPixels} 的整数`)
    }
    if (model.hiresFixMaxPixels !== undefined && model.supportsImg2Img !== true) {
      fail(`${where} 标了 hiresFixMaxPixels 却没有 supportsImg2Img`)
    }
    // 提示词配方：意图解析据此切换英文提示词的书写口径；qualityPrefix 允许为空串。
    if (typeof model.promptStyle !== 'string' || !PROMPT_STYLES.includes(model.promptStyle)) {
      fail(`${where} 的 promptStyle 必须是 ${PROMPT_STYLES.join(' | ')} 之一`)
    }
    if (typeof model.qualityPrefix !== 'string') {
      fail(`${where} 的 qualityPrefix 必须是字符串（没有质量词前缀时写空串）`)
    }
    // 官方触发词可选：只校验形状，缺省表示该模型没有作者声明的激活 token。
    if (model.triggerWords !== undefined) {
      if (!Array.isArray(model.triggerWords)) {
        fail(`${where} 的 triggerWords 必须是字符串数组`)
      }
      for (const token of model.triggerWords) {
        if (typeof token !== 'string' || !token.trim()) {
          fail(`${where} 的 triggerWords 含空值或非字符串`)
        }
      }
    }
    // 负向提示词能力：管线是否真的消费 negative_prompt（不是「cfg 是否 > 0」）。
    // diffusers 的 Flux2Pipeline 没有 negative_prompt 参数，所以 flux2 必须显式标 false；
    // 旧资产缺省时按 false 处理，避免界面/助手把无效参数当成有效能力。
    if (typeof model.supportsNegative !== 'boolean') {
      fail(`${where} 的 supportsNegative 必须是布尔值（管线是否真的消费 negative_prompt）`)
    }
    // 算力来源能力位（可选）：只能在指定远端后端运行的模型显式声明（如 9B 级权重只在
    // Colab A100/G4 跑得动，Kaggle 2×T4 必然 OOM）。缺省 = 契约全部已知来源可用，
    // 与历史资产语义一致；显式给出时必须是取值域内的非空、无重复数组，避免「写错来源名」
    // 让门控静默失效（漏掉的来源会被当成全可用）。
    // 取值域是 PROVIDER_IDS（含尚未开放选择的私有 Worker / 本机 GPU）：资产可以先声明，
    // 等对应来源可运行后无需再改模型文件。
    if (model.providers !== undefined) {
      const providers = model.providers
      const allowed = PROVIDER_IDS
      if (!Array.isArray(providers) || providers.length === 0) {
        fail(`${where} 的 providers 必须是非空数组（允许值：${allowed.join(' / ')}）`)
      }
      const unknown = providers.filter((id) => !allowed.includes(id))
      if (unknown.length > 0) {
        fail(
          `${where} 的 providers 含未知来源 ${unknown.join(', ')}（允许值：${allowed.join(' / ')}）`,
        )
      }
      if (new Set(providers).size !== providers.length) {
        fail(`${where} 的 providers 有重复项：${providers.join(', ')}`)
      }
    }
    // 图生图（垫图重绘）能力：可以缺省（缺省按 false 归一），显式给出时必须是布尔值。
    // 只有整套 diffusers 管线能用 AutoPipelineForImage2Image.from_pipe 复用的模型才能标 true。
    if ('supportsImg2Img' in model && typeof model.supportsImg2Img !== 'boolean') {
      fail(`${where} 的 supportsImg2Img 必须是布尔值（缺省按 false 处理）`)
    }
    // 模型原生参考生图能力（阶段十五 Phase C1）：必填布尔值，语义是「基础管线原生接收
    // image=[PIL...] 参考条件，宽高仍由请求决定，没有 strength / 蒙版」。
    // 与 supportsImg2Img 是两条不同的请求形状（`references` 数组 vs `reference` 单图），
    // 同一预设同时标 true 会让 Host / 客户端无法判断该走哪条路径，因此本轮要求互斥；
    // 未来某个模型两者都支持时，再放开这条联合约束并给客户端补「优先走哪条」的口径。
    if (typeof model.supportsReference !== 'boolean') {
      fail(`${where} 的 supportsReference 必须是布尔值（原生参考生图能力；不支持时写 false）`)
    }
    if (model.supportsReference === true && model.supportsImg2Img === true) {
      fail(
        `${where} 同时标了 supportsReference 与 supportsImg2Img：两者是互斥的请求形状` +
          '（原生参考图列表 vs 单图垫图重绘），Host / 客户端无法判断该走哪条路径；' +
          '本轮要求一个预设只声明一种参考能力',
      )
    }
    // 中文提示词原生理解能力：可以缺省（缺省按 false 归一），显式给出时必须是布尔值。
    if ('supportsChinese' in model && typeof model.supportsChinese !== 'boolean') {
      fail(`${where} 的 supportsChinese 必须是布尔值（缺省按 false 处理）`)
    }
    // 局部重绘（Inpaint）能力：能否用 AutoPipelineForInpainting.from_pipe 复用同一底座。
    // 首期只对 SDXL 家族开放，且必须同时支持图生图（蒙版叠在参考图上）。
    if ('supportsInpaint' in model && typeof model.supportsInpaint !== 'boolean') {
      fail(`${where} 的 supportsInpaint 必须是布尔值（缺省按 false 处理）`)
    }
    if (model.supportsInpaint === true && model.supportsImg2Img !== true) {
      fail(`${where} 标了 supportsInpaint 却没标 supportsImg2Img：局部重绘必须基于参考图`)
    }
    // SDXL ControlNet Union 结构控制（Phase 1）：只允许 SDXL 家族声明；三种模式必须
    // 是契约白名单的子集，缺省强度必须落在契约边界内。能力位与 reference 路径互斥
    // 是请求期约束，不由模型文件表达。
    if (model.supportsControlNet !== undefined && typeof model.supportsControlNet !== 'boolean') {
      fail(`${where} 的 supportsControlNet 必须是布尔值（缺省按 false 处理）`)
    }
    if (model.supportsControlNet === true) {
      if (
        String(model.family || '')
          .trim()
          .toUpperCase() !== 'SDXL'
      ) {
        fail(`${where} 标了 supportsControlNet，但当前只允许 SDXL 家族接入 Union ProMax`)
      }
      const modes = model.controlNetModes
      if (!Array.isArray(modes) || modes.length === 0) {
        fail(`${where} 标了 supportsControlNet 时必须声明非空 controlNetModes 数组`)
      }
      const unknownModes = modes.filter((mode) => !LIMITS.control.modes.includes(mode))
      if (unknownModes.length > 0) {
        fail(
          `${where} 的 controlNetModes 含未知模式 ${unknownModes.join(', ')}（允许值：${LIMITS.control.modes.join(' / ')}）`,
        )
      }
      if (new Set(modes).size !== modes.length) fail(`${where} 的 controlNetModes 含重复项`)
    } else if (model.controlNetModes !== undefined) {
      fail(`${where} 未声明 supportsControlNet 时不能单独出现 controlNetModes`)
    }
    if (model.controlDefaults !== undefined) {
      const defaults = model.controlDefaults
      if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
        fail(`${where} 的 controlDefaults 必须是 { strength, end } 对象`)
      }
      for (const [key, spec] of [
        ['strength', LIMITS.control.strength],
        ['end', LIMITS.control.end],
      ]) {
        const value = defaults[key]
        if (!Number.isFinite(value) || value < spec.min || value > spec.max) {
          fail(`${where} 的 controlDefaults.${key} 必须是 ${spec.min}..${spec.max} 之间的数字`)
        }
      }
    }
    // 专用 inpaint 权重（inpaintOnly）：只用于局部重绘，不能文生图/纯图生图。
    // 必须同时声明 supportsInpaint，且 pipeline 里要标 nativeInpaint（daemon 据此加载专用管线）。
    if ('inpaintOnly' in model && typeof model.inpaintOnly !== 'boolean') {
      fail(`${where} 的 inpaintOnly 必须是布尔值（缺省按 false 处理）`)
    }
    if (model.inpaintOnly === true) {
      if (model.supportsInpaint !== true) {
        fail(`${where} 标了 inpaintOnly 却没标 supportsInpaint`)
      }
      if (!model.pipeline || model.pipeline.nativeInpaint !== true) {
        fail(`${where} 标了 inpaintOnly 时 pipeline.nativeInpaint 必须为 true`)
      }
    }
    // 可调步数档位范围：fast 模型通常固定步数可省略或为 null；usable 模型提供 { min, max, step, fast, balanced, fine }。
    validateStepRange(where, model.stepRange, model.steps)
    validateCfgRange(where, model.cfgRange, model.cfg)
    if (
      model.promptMaxChars !== undefined &&
      (!Number.isSafeInteger(model.promptMaxChars) ||
        model.promptMaxChars < 2000 ||
        model.promptMaxChars > 16000)
    ) {
      fail(`${where} 的 promptMaxChars 必须是 2000..16000 的整数`)
    }
    if (model.requiresRuntimePlan && !model.runtimePlans) fail(`${where} 需要固定执行方案`)
    // 工坊场景标签（M4.2c）：可选字段，声明这款模型天生擅长出哪类作品。
    // 只作感知层的先验加分（见 web/logic/workshopPerception.js），不参与推理；
    // 取值必须命中契约场景白名单——写错等于「以为加了先验、其实没加」。
    if ('sceneTags' in model) {
      const tags = model.sceneTags
      if (!Array.isArray(tags) || tags.length === 0) {
        fail(`${where} 的 sceneTags 必须是非空数组（不声明就整块省略）`)
      }
      for (const tag of tags) {
        if (!WORKSHOP.scenes.includes(tag)) {
          fail(
            `${where} 的 sceneTags 含未知场景 ${JSON.stringify(tag)}（允许值：${WORKSHOP.scenes.join(' / ')}）`,
          )
        }
      }
      if (new Set(tags).size !== tags.length) fail(`${where} 的 sceneTags 含重复项`)
    }

    if (
      'promptGuide' in model &&
      (typeof model.promptGuide !== 'string' || !model.promptGuide.trim())
    ) {
      fail(`${where} 的 promptGuide 必须是非空字符串（不声明就整块省略）`)
    }
    if (model.mediaType !== undefined && !['image', 'video'].includes(model.mediaType)) {
      fail(`${where} 的 mediaType 只能是 "image" 或 "video"`)
    }
    if (
      model.category !== undefined &&
      (typeof model.category !== 'string' || !model.category.trim())
    ) {
      fail(`${where} 的 category 必须是非空字符串`)
    }
    if (
      model.vastProfile !== undefined &&
      (typeof model.vastProfile !== 'string' || !model.vastProfile.trim())
    ) {
      fail(`${where} 的 vastProfile 必须是非空字符串`)
    }
    if (model.mediaType === 'video') {
      const video = model.video
      if (!video || typeof video !== 'object' || Array.isArray(video)) {
        fail(`${where} 声明了 mediaType="video" 但缺少 video 能力块`)
      }
      if (video.kind !== 'native') fail(`${where} 的 video.kind 必须是 "native"`)
      if (typeof video.backend !== 'string' || !VIDEO.native.backends.includes(video.backend)) {
        fail(`${where} 的 video.backend 必须是 ${VIDEO.native.backends.join(' / ')} 之一`)
      }
      if (
        !Array.isArray(video.modes) ||
        video.modes.length === 0 ||
        video.modes.some((m) => !VIDEO.native.modes.includes(m))
      ) {
        fail(`${where} 的 video.modes 必须是 ${VIDEO.native.modes.join(' / ')} 的非空子集`)
      }
      if (!video.modes.includes(video.defaultMode)) {
        fail(`${where} 的 video.defaultMode 必须包含在 video.modes 中`)
      }
      if (
        !Number.isSafeInteger(video.fps) ||
        video.fps < VIDEO.native.fps.min ||
        video.fps > VIDEO.native.fps.max
      ) {
        fail(`${where} 的 video.fps 必须是 ${VIDEO.native.fps.min}..${VIDEO.native.fps.max} 的整数`)
      }
      if (
        !Array.isArray(video.resolutions) ||
        video.resolutions.length === 0 ||
        !video.resolutions.includes(video.defaultResolution)
      ) {
        fail(`${where} 的 video.resolutions 必须是非空数组且包含 defaultResolution`)
      }
      if (
        !Array.isArray(video.ratios) ||
        video.ratios.length === 0 ||
        !video.ratios.includes(video.defaultRatio)
      ) {
        fail(`${where} 的 video.ratios 必须是非空数组且包含 defaultRatio`)
      }
    } else if (model.video !== undefined) {
      fail(`${where} 未声明 mediaType="video" 时不能包含 video 能力块`)
    }
    const maintained = stampRuntimePlans(model)
    for (const plan of maintained.runtimePlans || []) {
      for (const evidence of maintained.runtimePolicy[plan.id].validation.evidence) {
        if (evidence.planDigest !== plan.digest)
          fail(`${where}: evidence digest does not match ${plan.id}`)
      }
    }
    models.push(maintained)
  }

  return models.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/** 公开预设视图：在预设基础上剔除仅远端消费的 pipeline，供 Client 安全打包。 */
function projectPublicPresets(presets) {
  return presets.map(
    ({
      pipeline,
      editions,
      generationTiers,
      runtimePlans,
      runtimePolicy,
      runtimePlanSchemaVersion,
      sdCpp,
      sharedSdCpp,
      ...rest
    }) => rest,
  )
}

function greatestCommonDivisor(left, right) {
  let a = Math.abs(left)
  let b = Math.abs(right)
  while (b) [a, b] = [b, a % b]
  return a || 1
}

/** Native model capacity intersected with every maintained execution plan. */
function executionSizeRangeOf(model) {
  const native = model.sizeRange
  const ranges = (Array.isArray(model.runtimePlans) ? model.runtimePlans : [])
    .map((plan) => plan?.requirements?.sizeRange)
    .filter((range) => range && typeof range === 'object' && !Array.isArray(range))
  if (ranges.length === 0) return { ...native }
  const steps = [
    native.step,
    ...ranges.map((range) => Number(range.step)).filter(Number.isSafeInteger),
  ]
  const step = steps.reduce(
    (result, value) => (result / greatestCommonDivisor(result, value)) * value,
    1,
  )
  const min = Math.max(native.min, ...ranges.map((range) => Number(range.min) || native.min))
  const max = Math.min(native.max, ...ranges.map((range) => Number(range.max) || native.max))
  const alignedMin = Math.ceil(min / step) * step
  const alignedMax = Math.floor(max / step) * step
  const planMaxPixels = Math.min(
    ...ranges.map((range) => {
      const explicit = Number(range.maxPixels)
      if (Number.isSafeInteger(explicit) && explicit > 0) return explicit
      const edge = Number(range.max)
      return Number.isSafeInteger(edge) && edge > 0 ? edge * edge : native.maxPixels
    }),
  )
  const maxPixels = Math.min(native.maxPixels, planMaxPixels)
  if (alignedMin > alignedMax || alignedMin * alignedMin > maxPixels) {
    fail(`模型 ${model.id} 的原生范围与运行方案范围没有可用交集`)
  }
  return { min: alignedMin, max: alignedMax, maxPixels, step }
}

/** 契约使用的预设视图：模型事实字段 + 卡面展示字段（family / short / description）。 */
function projectPresets(models) {
  return models.map((model) => {
    const variants = [...(variantProfilesOf(model) || [])]
    for (const local of Object.values(model.sdCpp.variants)) {
      if (
        !local.available ||
        !local.variantId ||
        variants.some((item) => item.id === local.variantId)
      )
        continue
      const downloadGb = Math.round((local.bytes / 1024 ** 3) * 100) / 100
      variants.push({
        id: local.variantId,
        label: { zh: local.precision, en: local.precision },
        precision: `GGUF ${local.precision}`,
        precisionTier: local.precisionTier,
        runtime: 'sd-cpp',
        downloadGb,
        peakVramMb: null,
        providers: ['local-gpu'],
        pipeline: { ...model.pipeline, downloadGb },
      })
    }
    const hasModes = variants.some((variant) => variant && typeof variant.mode === 'string')
    const baseMode = model.tier === 'usable' ? 'quality' : 'fast'
    const fullPrecision = String(model.pipeline?.dtype || 'bf16').toUpperCase()
    const stepsRange = model.stepRange
      ? { min: model.stepRange.min, max: model.stepRange.max }
      : null
    const promptMaxChars = model.promptMaxChars ?? LIMITS.prompt.maxChars
    const supportedOperations = {
      img2img: model.supportsImg2Img === true,
      // Hires Fix reuses the img2img recipe with one additional tile blender.
      hiresFix: model.supportsImg2Img === true && Number.isSafeInteger(model.hiresFixMaxPixels),
      inpaint: model.supportsInpaint === true,
      reference: model.supportsReference === true,
      control: model.supportsControlNet === true,
    }
    const precisionOptions =
      variants.length > 0
        ? [
            {
              id: 'full',
              label: { zh: `满血 ${fullPrecision}`, en: `Full ${fullPrecision}` },
              precision: fullPrecision,
              downloadGb: model.measured.downloadGb ?? model.pipeline.downloadGb ?? null,
              peakVramMb: model.measured.peakVramMb ?? null,
              ...(hasModes ? { mode: baseMode, precisionTier: 'full' } : {}),
              ...(Array.isArray(model.providers) ? { providers: [...model.providers] } : {}),
            },
            ...variants.map((variant) => ({
              id: variant.id,
              label: { ...variant.label },
              precision: variant.precision,
              downloadGb: variant.downloadGb,
              peakVramMb: variant.peakVramMb ?? null,
              ...(variant.mode ? { mode: variant.mode } : hasModes ? { mode: baseMode } : {}),
              ...(variant.precisionTier ? { precisionTier: variant.precisionTier } : {}),
              ...(variant.tier ? { tier: variant.tier } : {}),
              ...(variant.steps !== undefined ? { steps: variant.steps } : {}),
              ...(variant.cfg !== undefined ? { cfg: variant.cfg } : {}),
              ...(variant.cfgRange !== undefined ? { cfgRange: variant.cfgRange } : {}),
              ...(variant.stepRange !== undefined ? { stepRange: variant.stepRange } : {}),
              ...(Array.isArray(variant.providers ?? model.providers)
                ? { providers: [...(variant.providers ?? model.providers)] }
                : {}),
            })),
          ]
        : undefined
    return {
      id: model.id,
      label: model.label,
      family: model.family,
      short: model.short,
      description: model.description,
      repo: model.repo,
      params: model.params,
      license: model.license,
      licenseKind: model.licenseKind,
      ...(model.licenseNotice ? { licenseNotice: model.licenseNotice } : {}),
      gated: model.gated,
      gpus: model.gpus,
      downloadGb: model.measured.downloadGb,
      size: model.size,
      sizeStep: model.sizeStep,
      sizeRange: { ...model.sizeRange },
      executionSizeRange: executionSizeRangeOf(model),
      ...(model.recommendedMaxPixels !== undefined
        ? { recommendedMaxPixels: model.recommendedMaxPixels }
        : {}),
      ...(model.hiresFixMaxPixels !== undefined
        ? { hiresFixMaxPixels: model.hiresFixMaxPixels }
        : {}),
      steps: model.steps,
      stepRange: model.stepRange || null,
      stepsRange,
      cfg: model.cfg,
      ...(model.cfgRange ? { cfgRange: model.cfgRange } : {}),
      peakVramMb: model.measured.peakVramMb,
      loadSeconds: model.measured.loadSeconds,
      steadySeconds: model.measured.steadySeconds,
      tier: model.tier,
      negativeHint: model.negativeHint,
      promptStyle: model.promptStyle,
      qualityPrefix: model.qualityPrefix,
      ...(Array.isArray(model.triggerWords) && model.triggerWords.length > 0
        ? { triggerWords: model.triggerWords }
        : {}),
      ...(typeof model.promptGuide === 'string' && model.promptGuide.trim()
        ? { promptGuide: model.promptGuide.trim() }
        : {}),
      promptMaxChars,
      ...(model.requiresRuntimePlan ? { requiresRuntimePlan: true } : {}),
      loraLoader: model.pipeline.loader,
      // 中文提示词原生理解能力：面板据此显示语言能力标记与英文提醒，助手决定是否免翻译。
      supportsChinese: model.supportsChinese === true,
      // 图生图（垫图重绘）能力：客户端据此决定是否允许放参考图；daemon 侧还会按 loader 兜底。
      supportsImg2Img: model.supportsImg2Img === true,
      // Two-stage, low-strength img2img is available only when the same loader
      // can derive an img2img pipeline from the loaded base.
      supportsHiresFix:
        model.supportsImg2Img === true && Number.isSafeInteger(model.hiresFixMaxPixels),
      // 模型原生参考生图能力：客户端据此开放「1~N 张参考图」槽位；daemon 侧按 loader 白名单兜底。
      supportsReference: model.supportsReference === true,
      // 局部重绘（Inpaint）能力：客户端据此决定是否开放涂抹蒙版；daemon 侧同样按 loader 兜底。
      supportsInpaint: model.supportsInpaint === true,
      // SDXL ControlNet Union 结构控制：客户端据此显示线稿 / 轻涂 / 轮廓入口，
      // Host / Worker 按同一能力位与模式白名单兜底。
      supportsControlNet: model.supportsControlNet === true,
      ...(Array.isArray(model.controlNetModes)
        ? { controlNetModes: [...model.controlNetModes] }
        : {}),
      ...(model.controlDefaults ? { controlDefaults: { ...model.controlDefaults } } : {}),
      // 跨端统一的操作能力对象：bridge / Worker 不再按 loader 字符串自行推断。
      supportedOperations,
      // 专用局部重绘权重：只能带蒙版使用（不做文生图 / 纯图生图），客户端与 daemon 都要拦。
      inpaintOnly: model.inpaintOnly === true,
      // 负向提示词能力：客户端据此显隐「排除项」、助手据此决定是否输出 negative。
      supportsNegative: model.supportsNegative === true,
      // 工坊场景标签（M4.2c，可选）：显式声明时才输出该字段，缺省 = 「这款模型没有场景偏向」。
      // 不写空数组 / null，保证未声明该字段的模型对外快照逐字不变。
      ...(Array.isArray(model.sceneTags) ? { sceneTags: [...model.sceneTags] } : {}),
      // 算力来源能力位（可选）：显式声明时才输出该字段，缺省 = Kaggle / Colab 都可用。
      // 未声明的模型不写空数组 / null，保证既有 10 个模型的对外快照逐字不变。
      ...(Array.isArray(model.providers) ? { providers: [...model.providers] } : {}),
      // 开源自托管视频模型一等公民字段（显式声明时输出）。
      ...(model.mediaType ? { mediaType: model.mediaType } : {}),
      ...(model.category ? { category: model.category } : {}),
      ...(model.vastProfile ? { vastProfile: model.vastProfile } : {}),
      ...(model.video ? { video: structuredClone(model.video) } : {}),
      // 精度档（可选）：Client 用 precisionOptions 画选择器，Host 从
      // runtimePlans[].presentation 取得完整加载描述；不再生成顶层 variants。
      ...(precisionOptions ? { precisionOptions } : {}),
      sizeOptions: model.sizeOptions,
      pipeline: model.pipeline,
      ...(model.runtimePlans
        ? {
            runtimePlanSchemaVersion: model.runtimePlanSchemaVersion,
            editions: model.editions,
            generationTiers: model.generationTiers,
            runtimePlans: model.runtimePlans,
            runtimePolicy: model.runtimePolicy,
          }
        : {}),
    }
  })
}

/** 生成文件头（三份投影共用）。 */
function bannerOf(sources) {
  return [
    '/**',
    ` * 本文件由 tools/build-assets.mjs 从 ${sources} 生成，请勿手改。`,
    ' * 修改模型请编辑 models/<id>/ 下的源文件，然后运行 npm run models:build。',
    ' */',
    '',
  ].join('\n')
}

/** 渲染 Host 兼容层：PRESETS 仍含 pipeline，PUBLIC_PRESETS 已剔除。 */
export function renderGenerated(models) {
  const banner = bannerOf('models/<id>/{spec,backends/*}.json')
  const presets = projectPresets(models)
  const publicJson = JSON.stringify(projectPublicPresets(presets), null, 2)
  const presetsJson = JSON.stringify(presets, null, 2)
  return `${banner}export const PUBLIC_PRESETS = ${publicJson}\n\nexport const PRESETS = ${presetsJson}\n`
}

/** 渲染渲染进程投影：无 pipeline / 权重 URL / 哈希，体积只保留展示需要的体积数字。 */
export function renderUiGenerated(models) {
  const projectAsset = (asset) => ({
    id: asset.id,
    variantId: asset.variantId,
    label: asset.label,
    available: asset.available !== false,
    ...(asset.mode !== undefined ? { mode: asset.mode } : {}),
    ...(asset.precision !== undefined ? { precision: asset.precision } : {}),
    ...(asset.precisionTier !== undefined ? { precisionTier: asset.precisionTier } : {}),
    ...(asset.minVramMb !== undefined ? { minVramMb: asset.minVramMb } : {}),
    ...(asset.loader !== undefined ? { loader: asset.loader } : {}),
    ...(asset.splitDiffusion !== undefined ? { splitDiffusion: asset.splitDiffusion } : {}),
    ...(asset.supportsReference !== undefined
      ? { supportsReference: asset.supportsReference }
      : {}),
    ...(asset.maxReferences !== undefined ? { maxReferences: asset.maxReferences } : {}),
    ...(asset.gated !== undefined ? { gated: asset.gated } : {}),
    ...(asset.reason !== undefined ? { reason: asset.reason } : {}),
    ...(asset.sampling !== undefined ? { sampling: asset.sampling } : {}),
    ...(asset.steps !== undefined ? { steps: asset.steps } : {}),
    ...(asset.cfg !== undefined ? { cfg: asset.cfg } : {}),
    ...(asset.stepRange !== undefined ? { stepRange: asset.stepRange } : {}),
    ...(asset.cfgRange !== undefined ? { cfgRange: asset.cfgRange } : {}),
    bytes: asset.bytes ?? 0,
    files: (asset.files ?? []).map((file) => ({
      key: file.key,
      file: file.file,
      bytes: file.bytes,
    })),
  })
  const modelAssets = {}
  const variantAssets = {}
  for (const model of models) {
    if (model.sdCpp.default) modelAssets[model.id] = projectAsset(model.sdCpp.default)
    for (const [key, asset] of Object.entries(model.sdCpp.variants))
      variantAssets[key] = projectAsset(asset)
  }
  const previewTae = Object.fromEntries(
    Object.entries(models[0].sharedSdCpp.previewTae ?? {}).map(([key, asset]) => [
      key,
      { id: asset.id, loader: asset.loader, file: asset.file, bytes: asset.bytes },
    ]),
  )
  return [
    bannerOf('models/<id>/{spec,backends/diffusers}.json（仅产品字段）'),
    `export const PUBLIC_PRESETS = ${JSON.stringify(projectPublicPresets(projectPresets(models)), null, 2)}`,
    `export const LOCAL_GPU_UI_MODEL_ASSETS = ${JSON.stringify(modelAssets, null, 2)}`,
    `export const LOCAL_GPU_UI_VARIANT_ASSETS = ${JSON.stringify(variantAssets, null, 2)}`,
    `export const LOCAL_GPU_UI_PREVIEW_TAE_ASSETS = ${JSON.stringify(previewTae, null, 2)}`,
    '',
  ].join('\n')
}

/** 渲染 Host / Worker 的本机 GPU 投影（含下载 URL 与 SHA-256）。 */
export function renderLocalGpuGenerated(models) {
  const modelAssets = {}
  const variantAssets = {}
  for (const model of models) {
    if (model.sdCpp.default) modelAssets[model.id] = model.sdCpp.default
    for (const [key, asset] of Object.entries(model.sdCpp.variants)) variantAssets[key] = asset
  }
  const shared = models[0].sharedSdCpp
  const body = [
    `export const LOCAL_GPU_ENGINES = ${JSON.stringify({ vulkan: shared.engine.vulkan, cuda: shared.engine.cuda }, null, 2)}`,
    `export const LOCAL_GPU_PREVIEW_TAE_ASSETS = ${JSON.stringify(shared.previewTae ?? {}, null, 2)}`,
    `export const LOCAL_GPU_MODEL_ASSETS = ${JSON.stringify(modelAssets, null, 2)}`,
    `export const LOCAL_GPU_VARIANT_ASSETS = ${JSON.stringify(variantAssets, null, 2)}`,
  ].join('\n\n')
  return `${bannerOf('models/<id>/backends/sd-cpp.json + models/_shared/sd-cpp.json')}${body}\n`
}

/** 渲染 Worker 契约所需的模型子集（体积极小，供 shared/contract.js 直接 import）。 */
export function renderContractGenerated(models) {
  const presets = projectPresets(models)
  const modelContracts = Object.fromEntries(
    presets.map((preset) => [
      preset.id,
      {
        loader: preset.pipeline.loader,
        base: preset.pipeline.base,
        repo: preset.repo,
        sizeStep: preset.sizeStep,
        sizeRange: preset.executionSizeRange || preset.sizeRange,
        ...(preset.recommendedMaxPixels !== undefined
          ? { recommendedMaxPixels: preset.recommendedMaxPixels }
          : {}),
        promptMaxChars: preset.promptMaxChars,
        stepsRange: preset.stepsRange,
        ...(preset.cfgRange ? { cfgRange: preset.cfgRange } : {}),
        ...(preset.mediaType ? { mediaType: preset.mediaType } : {}),
        ...(preset.video
          ? { video: { kind: preset.video.kind, backend: preset.video.backend } }
          : {}),
        supportedOperations: preset.supportedOperations,
      },
    ]),
  )
  return `${bannerOf('models/<id>/{spec,backends/diffusers}.json（Worker 契约子集）')}export const MODEL_CONTRACTS = ${JSON.stringify(modelContracts, null, 2)}\n`
}

/** 读取生成文件内容；不存在返回 null。 */
export async function readGenerated() {
  try {
    return await readFile(join(ROOT, GENERATED_REL), 'utf8')
  } catch {
    return null
  }
}

/** 读取任一生成物；不存在返回 null。 */
async function readGeneratedAt(rel) {
  try {
    return await readFile(join(ROOT, rel), 'utf8')
  } catch {
    return null
  }
}

/** 生成物清单：rel → 渲染函数。 */
function generatedArtifacts(models) {
  return [
    [GENERATED_REL, renderGenerated(models)],
    [UI_GENERATED_REL, renderUiGenerated(models)],
    [LOCAL_GENERATED_REL, renderLocalGpuGenerated(models)],
    [CONTRACT_GENERATED_REL, renderContractGenerated(models)],
  ]
}

/** 生成或校验；返回 { ok, models, wrote }，失败抛错。 */
async function buildAssets({ check = false } = {}) {
  const models = await loadModels()
  const previous = JSON.parse(await readFile(join(ROOT, PLAN_LOCK_REL), 'utf8'))
  const expectedLock = extendRuntimePlanLock(models, previous)
  if (JSON.stringify(previous) !== JSON.stringify(expectedLock)) {
    if (check || !process.argv.includes('--update-plan-lock'))
      fail('执行方案修订未登记：请运行 npm run models:build -- --update-plan-lock')
    await writeFile(join(ROOT, PLAN_LOCK_REL), `${JSON.stringify(expectedLock, null, 2)}\n`, 'utf8')
  }
  if (check) {
    const stale = []
    for (const [rel, expected] of generatedArtifacts(models)) {
      const actual = await readGeneratedAt(rel)
      if (actual !== expected)
        stale.push(actual === null ? `${rel} 不存在` : `${rel} 与 models/ 不同步`)
    }
    if (stale.length === 0) return { ok: true, models, wrote: false }
    fail(`${stale.join('；')}：请运行 npm run models:build`)
  }
  for (const [rel, expected] of generatedArtifacts(models)) {
    await writeFile(join(ROOT, rel), expected, 'utf8')
  }
  return { ok: true, models, wrote: true }
}

async function main() {
  const check = process.argv.includes('--check')
  const result = await buildAssets({ check })
  const ids = result.models.map((model) => model.id).join(', ')
  if (check) {
    console.log(`模型资产与生成文件一致（${result.models.length} 个：${ids}）`)
    return
  }
  console.log(
    `已生成 ${GENERATED_REL} / ${UI_GENERATED_REL} / ${LOCAL_GENERATED_REL} / ${CONTRACT_GENERATED_REL}` +
      `（${result.models.length} 个模型：${ids}）`,
  )
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`模型资产构建失败：${error?.message ?? error}`)
    process.exitCode = 1
  })
}
