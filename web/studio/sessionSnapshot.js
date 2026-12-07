/**
 * 工作台统一持久化层（sessionStorage + localStorage，带 schemaVersion 版本号）。
 *
 * 集中收口工作台的所有本地存储通道，替代分散在各 hook 里的零散 `window.localStorage` 读写：
 *  1. `STUDIO_SESSION_KEY`（sessionStorage）：跨侧栏切换保留当前焦点、多作品草稿、工具草稿与视图态；
 *  2. `STUDIO_DRAFTS_KEY`（localStorage）：跨应用重启保留未提交创作草稿（30 天过期）；
 *  3. `AUTOSAVE_DRAFT_KEY`（localStorage）：空白画布输入 300ms 防抖兜底保存；
 *  4. `SAVED_PRESET_PREFIX` / `SAVED_MODE_PRESET_PREFIX` / `SAVED_MESH3D_KEY`（localStorage）：
 *     按算力来源与创作模式记住上次选中的预设与 3D 参数。
 */

export const STUDIO_SNAPSHOT_VERSION = 2
export const STUDIO_SESSION_KEY = 'our-imagen.studio.session.v1'
export const STUDIO_DRAFTS_KEY = 'our-imagen.studio.drafts.v1'
export const AUTOSAVE_DRAFT_KEY = 'our-imagen.studio.autosave-draft.v1'

const SAVED_PRESET_PREFIX = 'aigc_studio_preset:'
const SAVED_MODE_PRESET_PREFIX = 'aigc_studio_mode_preset:'
const SAVED_MESH3D_KEY = 'aigc_studio_mesh3d_form'
const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

function storageOf(kind) {
  try {
    if (typeof window !== 'undefined' && window && window[kind]) return window[kind]
  } catch {
    // 隐私模式或受限上下文拒绝访问 storage 时静默退化。
  }
  return null
}

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function readJson(kind, key) {
  const storage = storageOf(kind)
  if (!storage || typeof storage.getItem !== 'function') return null
  try {
    const raw = storage.getItem(key)
    if (!raw || typeof raw !== 'string') return null
    return safeObject(JSON.parse(raw))
  } catch {
    return null
  }
}

function writeJson(kind, key, payload) {
  const storage = storageOf(kind)
  const obj = safeObject(payload)
  if (!storage || typeof storage.setItem !== 'function' || !obj) return false
  try {
    storage.setItem(key, JSON.stringify(obj))
    return true
  } catch {
    return false
  }
}

function removeKey(kind, key) {
  const storage = storageOf(kind)
  if (!storage || typeof storage.removeItem !== 'function') return false
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** 兼容读取 v1（无 schemaVersion）与 v2 快照，并丢弃无法识别的未来不兼容结构。 */
function normalizeSnapshotEnvelope(parsed) {
  if (!parsed) return null
  const version = parsed.schemaVersion === undefined ? 1 : Number(parsed.schemaVersion)
  if (!Number.isFinite(version) || version < 1 || version > STUDIO_SNAPSHOT_VERSION) return null
  return parsed
}

export function readStudioSession() {
  return normalizeSnapshotEnvelope(readJson('sessionStorage', STUDIO_SESSION_KEY))
}

export function writeStudioSession(snapshot) {
  const payload = safeObject(snapshot)
  if (!payload) return false
  const envelope = { ...payload, schemaVersion: STUDIO_SNAPSHOT_VERSION }
  if (writeJson('sessionStorage', STUDIO_SESSION_KEY, envelope)) return true
  // 蒙版 base64 过大触发配额超限时，退一步只保存表单草稿与焦点状态。
  return writeJson('sessionStorage', STUDIO_SESSION_KEY, {
    ...envelope,
    imageToolWorkDrafts: {},
  })
}

export function clearStudioSession() {
  return removeKey('sessionStorage', STUDIO_SESSION_KEY)
}

/**
 * 读取跨应用重启保留的草稿上下文。
 *
 * 只保存「还在写、还没提交」的部分（表单、来源、工作区焦点与空白草稿），
 * 不保存视图 / 面板 / 对话，避免重启后回到一个陌生的页面；超过 30 天自动丢弃。
 */
export function readStudioDrafts() {
  const parsed = normalizeSnapshotEnvelope(readJson('localStorage', STUDIO_DRAFTS_KEY))
  if (!parsed) return null
  const savedAt = Number(parsed.savedAt)
  if (Number.isFinite(savedAt) && savedAt > 0 && Date.now() - savedAt > DRAFT_MAX_AGE_MS) {
    removeKey('localStorage', STUDIO_DRAFTS_KEY)
    return null
  }
  return parsed
}

export function writeStudioDrafts(snapshot) {
  const payload = safeObject(snapshot)
  if (!payload) return false
  return writeJson('localStorage', STUDIO_DRAFTS_KEY, {
    ...payload,
    schemaVersion: STUDIO_SNAPSHOT_VERSION,
    savedAt: Date.now(),
  })
}

export function clearStudioDrafts() {
  return removeKey('localStorage', STUDIO_DRAFTS_KEY)
}

// ---- 偏好记忆与空白画布轻量自动保存 ---------------------------------------

export function readSavedPreset(provider) {
  if (!provider) return ''
  const storage = storageOf('localStorage')
  if (!storage || typeof storage.getItem !== 'function') return ''
  try {
    return storage.getItem(`${SAVED_PRESET_PREFIX}${provider}`) || ''
  } catch {
    return ''
  }
}

export function writeSavedPreset(provider, presetId) {
  if (!provider || !presetId) return false
  const storage = storageOf('localStorage')
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(`${SAVED_PRESET_PREFIX}${provider}`, presetId)
    return true
  } catch {
    return false
  }
}

export function readSavedModePreset(mode) {
  if (!mode) return ''
  const storage = storageOf('localStorage')
  if (!storage || typeof storage.getItem !== 'function') return ''
  try {
    return storage.getItem(`${SAVED_MODE_PRESET_PREFIX}${mode}`) || ''
  } catch {
    return ''
  }
}

export function writeSavedModePreset(mode, presetId) {
  if (!mode || !presetId) return false
  const storage = storageOf('localStorage')
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(`${SAVED_MODE_PRESET_PREFIX}${mode}`, presetId)
    return true
  } catch {
    return false
  }
}

export function readSavedMesh3dForm() {
  return readJson('localStorage', SAVED_MESH3D_KEY)
}

export function writeSavedMesh3dForm(value) {
  return writeJson('localStorage', SAVED_MESH3D_KEY, value)
}

export function readAutosavedDraft() {
  const parsed = readJson('localStorage', AUTOSAVE_DRAFT_KEY)
  if (!parsed) return null
  const prompt = typeof parsed.prompt === 'string' ? parsed.prompt : ''
  const negative = typeof parsed.negative === 'string' ? parsed.negative : ''
  if (!prompt.trim() && !negative.trim()) return null
  return {
    prompt,
    negative,
    ...(typeof parsed.seed === 'string' ? { seed: parsed.seed } : {}),
  }
}

export function writeAutosavedDraft(form) {
  const payload = safeObject(form)
  if (!payload) return false
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : ''
  const negative = typeof payload.negative === 'string' ? payload.negative : ''
  if (!prompt.trim() && !negative.trim()) {
    removeKey('localStorage', AUTOSAVE_DRAFT_KEY)
    return true
  }
  return writeJson('localStorage', AUTOSAVE_DRAFT_KEY, {
    prompt,
    negative,
    seed: typeof payload.seed === 'string' ? payload.seed : '',
    savedAt: Date.now(),
  })
}

export function clearAutosavedDraft() {
  return removeKey('localStorage', AUTOSAVE_DRAFT_KEY)
}
