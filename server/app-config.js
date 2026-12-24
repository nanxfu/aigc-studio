/**
 * 应用全局配置与凭据（脱离工作区，跟随桌面客户端）。
 *
 * 磁盘布局（docs/MIGRATION_SPEC.md §4.2，目录默认 `%APPDATA%\aigc-studio\`）：
 *   - `app-config.json`：全局配置（0600），记录工作区、界面语言/主题、LLM 非敏感字段与算力覆盖项；
 *   - `credentials/llm.json`：LLM API Key（0600），**不**写进 app-config.json、不对外回传原文；
 *   - 其余凭据（kaggle / colab）仍由各自模块管理，本文件不重复托管。
 *
 * 设计约束：
 *  - 原子写（同目录临时文件 + rename）、目录 0700、文件 0600，启动/写入前清理遗留临时文件；
 *  - 文件不存在 / JSON 损坏 / 字段非法都静默降级（逐字段回退默认值），不阻塞服务启动；
 *  - LLM 字段的校验与脱敏复用 `server/llm/config.js`（与运行时归一化同一口径）。
 */

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { SALAD, VAST } from '../shared/contract.js'
import { publicLlmProviders } from '../shared/llm-providers.js'
import { normalizeUiLang } from '../shared/locale.js'
import { applyImageApiSettingsPatch, normalizeImageApiKeys, normalizeImageApiState, withNormalizedImageApi } from './app-config/image-api.js'
import { applyLocalModelToggle, normalizeLocalModelsDir } from './app-config/local-models.js'
import { defaultDataDir, normalizeAbsolutePath } from './app-config/paths.js'
import { applyPreferencesPatch } from './app-config/preferences.js'
import { applySaladSettingsPatch, normalizeSaladState, withNormalizedSalad } from './app-config/salad.js'
import { applyVastSettingsPatch, normalizeVastState, withNormalizedVast } from './app-config/vast.js'
import {
  APP_CONFIG_SCHEMA,
  COMPUTE_KEYS,
  DEFAULT_TELEMETRY,
  DEFAULT_UPDATE,
  MAX_RECENT_WORKSPACES,
  UI_LANGS,
  UI_THEMES,
  cloneState,
  defaultState,
  normalizeComputeState,
  normalizeDisabledLocalModels,
  normalizeExperimentalState,
  normalizeLlmStored,
  normalizeTelemetryState,
  normalizeUiState,
  normalizeUpdateSettings,
  normalizeWorkspaceState,
  validateUpdatePatch,
} from './app-config/state.js'
import { WORKER_TOKEN_MAX_CHARS, applyWorkerSettingsPatch } from './app-config/worker.js'
import { decryptSecret, encryptSecret, parseCredentialKey } from './app-config/credentials.js'
import { createSerialQueue, removeStaleTemps, writeFileAtomic } from './fs-atomic.js'
import { normalizeLlmConfig } from './llm/config.js'
import { createLogger } from './log.js'
import { normalizeWorkerEndpoint } from './providers/worker-url.js'
import { isPlainObject } from './utils/object.js'

export {
  APP_CONFIG_SCHEMA,
  COMPUTE_KEYS,
  DEFAULT_TELEMETRY,
  DEFAULT_UPDATE,
  MAX_RECENT_WORKSPACES,
  UI_LANGS,
  UI_THEMES,
  defaultDataDir,
  normalizeComputeState,
  normalizeImageApiState,
  normalizeSaladState,
  normalizeUpdateSettings,
  normalizeWorkspaceState,
  validateUpdatePatch,
}

const defaultLog = createLogger({ scope: 'app-config' })

/** 配置文件体积上限：防手改出超大 JSON 拖慢启动。 */
const MAX_CONFIG_BYTES = 256 * 1024
const CONFIG_FILE = 'app-config.json'
const CREDENTIALS_DIR = 'credentials'
const LLM_CREDENTIALS_FILE = 'llm.json'
const WORKER_CREDENTIALS_FILE = 'workers.json'
// 商业生图 API 的 Key 按服务商分仓保存（切换服务商不会丢上一家的 Key）。
const IMAGE_API_CREDENTIALS_FILE = 'image-api.json'
const SALAD_CREDENTIALS_FILE = 'salad.json'
const VAST_CREDENTIALS_FILE = 'vast.json'
const TEMP_PREFIX = `${CONFIG_FILE}.tmp-`
const LLM_TEMP_PREFIX = `${LLM_CREDENTIALS_FILE}.tmp-`
const WORKER_TEMP_PREFIX = `${WORKER_CREDENTIALS_FILE}.tmp-`
const IMAGE_API_TEMP_PREFIX = `${IMAGE_API_CREDENTIALS_FILE}.tmp-`
const SALAD_TEMP_PREFIX = `${SALAD_CREDENTIALS_FILE}.tmp-`
const VAST_TEMP_PREFIX = `${VAST_CREDENTIALS_FILE}.tmp-`
// ---- 磁盘 I/O -----------------------------------------------------------

async function readJsonFile(filePath) {
  let info
  try {
    info = await stat(filePath)
  } catch {
    return null
  }
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return null
  try {
    const text = await readFile(filePath, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 创建应用全局配置存储。
 *
 * @param {{ dataDir?: string, credentialKey?: string, log?: object }} [options]
 * @returns {object} 见各方法注释
 */
export function createAppConfig(options = {}) {
  const log = options.log ?? defaultLog
  const defaultLang = normalizeUiLang(options.defaultLang) ?? 'zh'
  const root = resolve(options.dataDir ?? defaultDataDir())
  const secretKey = parseCredentialKey(options.credentialKey ?? process.env.AIGC_STUDIO_CREDENTIAL_KEY)
  // 运行形态决定匿名遥测是否真的会出站（开发态 / 测试 / 显式禁用）。
  // 只影响「生效状态」的展示，不写回用户偏好：用户开关保持不变。
  const telemetryUploadSuppressed = options.telemetryUploadSuppressed === true
  const configPath = join(root, CONFIG_FILE)
  const credentialsDir = join(root, CREDENTIALS_DIR)
  const llmCredentialsPath = join(credentialsDir, LLM_CREDENTIALS_FILE)
  const workerCredentialsPath = join(credentialsDir, WORKER_CREDENTIALS_FILE)
  const imageApiCredentialsPath = join(credentialsDir, IMAGE_API_CREDENTIALS_FILE)
  const saladCredentialsPath = join(credentialsDir, SALAD_CREDENTIALS_FILE)
  const vastCredentialsPath = join(credentialsDir, VAST_CREDENTIALS_FILE)
  const serialize = createSerialQueue()

  let state = defaultState(defaultLang)
  let apiKey = ''
  let workerEndpointUrl = ''
  let workerToken = ''
  // 商业生图 API：服务商 id → Key（只在进程内保存，落盘走加密凭据文件）。
  let imageApiKeys = {}
  let saladApiKey = ''
  let vastApiKey = ''
  let loaded = false

  async function writeConfig(next) {
    const text = `${JSON.stringify(next, null, 2)}\n`
    await writeFileAtomic(configPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: TEMP_PREFIX,
      encoding: 'utf8',
    })
  }

  async function writeLlmCredentials(nextApiKey) {
    if (!nextApiKey) {
      await rm(llmCredentialsPath, { force: true }).catch(() => {})
      return
    }
    const payload = secretKey
      ? encryptSecret(nextApiKey, secretKey)
      : { schema: APP_CONFIG_SCHEMA, apiKey: nextApiKey }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await writeFileAtomic(llmCredentialsPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: LLM_TEMP_PREFIX,
      encoding: 'utf8',
    })
    await chmod(credentialsDir, 0o700).catch(() => {})
  }

  async function writeWorkerCredentials(nextToken) {
    if (!nextToken) {
      await rm(workerCredentialsPath, { force: true }).catch(() => {})
      return
    }
    const payload = secretKey
      ? encryptSecret(nextToken, secretKey)
      : { schema: APP_CONFIG_SCHEMA, token: nextToken }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await writeFileAtomic(workerCredentialsPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: WORKER_TEMP_PREFIX,
      encoding: 'utf8',
    })
    await chmod(credentialsDir, 0o700).catch(() => {})
  }

  /**
   * 写商业生图 API 的 Key（按服务商为键的映射）。
   *
   * 与 LLM Key 同口径：有主密钥时整块加密；没有主密钥退回 0600 明文（Windows 上
   * chmod 基本无效，但仍然尽力）。全部为空时删除文件，不留下空壳。
   */
  async function writeImageApiCredentials(nextKeys) {
    const keys = normalizeImageApiKeys(nextKeys)
    if (Object.keys(keys).length === 0) {
      await rm(imageApiCredentialsPath, { force: true }).catch(() => {})
      return
    }
    const plaintext = JSON.stringify(keys)
    const payload = secretKey
      ? encryptSecret(plaintext, secretKey)
      : { schema: APP_CONFIG_SCHEMA, keys }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await writeFileAtomic(imageApiCredentialsPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: IMAGE_API_TEMP_PREFIX,
      encoding: 'utf8',
    })
    await chmod(credentialsDir, 0o700).catch(() => {})
  }

  /** Salad API Key：与 LLM / Worker Key 同一套 AES-256-GCM 口径。 */
  async function writeSaladCredentials(nextApiKey) {
    if (!nextApiKey) {
      await rm(saladCredentialsPath, { force: true }).catch(() => {})
      return
    }
    const payload = secretKey
      ? encryptSecret(nextApiKey, secretKey)
      : { schema: APP_CONFIG_SCHEMA, apiKey: nextApiKey }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await writeFileAtomic(saladCredentialsPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: SALAD_TEMP_PREFIX,
      encoding: 'utf8',
    })
    await chmod(credentialsDir, 0o700).catch(() => {})
  }

  /** Vast API Key：与 LLM / Worker / Salad Key 同一套 AES-256-GCM 口径。 */
  async function writeVastCredentials(nextApiKey) {
    if (!nextApiKey) {
      await rm(vastCredentialsPath, { force: true }).catch(() => {})
      return
    }
    const payload = secretKey
      ? encryptSecret(nextApiKey, secretKey)
      : { schema: APP_CONFIG_SCHEMA, apiKey: nextApiKey }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await writeFileAtomic(vastCredentialsPath, text, {
      ensureDir: true,
      dirMode: 0o700,
      fileMode: 0o600,
      cleanStale: true,
      tempPrefix: VAST_TEMP_PREFIX,
      encoding: 'utf8',
    })
    await chmod(credentialsDir, 0o700).catch(() => {})
  }

  async function load() {
    await mkdir(credentialsDir, { recursive: true, mode: 0o700 }).catch(() => {})
    await removeStaleTemps(root, TEMP_PREFIX).catch(() => {})
    await removeStaleTemps(credentialsDir, LLM_TEMP_PREFIX).catch(() => {})
    await removeStaleTemps(credentialsDir, WORKER_TEMP_PREFIX).catch(() => {})
    await removeStaleTemps(credentialsDir, IMAGE_API_TEMP_PREFIX).catch(() => {})
    await removeStaleTemps(credentialsDir, SALAD_TEMP_PREFIX).catch(() => {})
    await removeStaleTemps(credentialsDir, VAST_TEMP_PREFIX).catch(() => {})

    const raw = await readJsonFile(configPath)
    const next = defaultState(defaultLang)
    let updateMigrated = false
    if (isPlainObject(raw)) {
      next.workspace = normalizeWorkspaceState(raw.workspace)
      next.ui = normalizeUiState(raw.ui, defaultLang)
      // Older installations keep their normal startup; the guide remains available in Settings.
      next.onboarding = isPlainObject(raw.onboarding)
        && raw.onboarding.version === 1
        && ['pending', 'completed', 'skipped'].includes(raw.onboarding.status)
        ? { version: 1, status: raw.onboarding.status }
        : { version: 1, status: 'skipped' }
      next.llm = normalizeLlmStored(raw.llm)
      next.compute = normalizeComputeState(raw.compute)
      const legacyUpdateCheck = isPlainObject(raw.compute) ? raw.compute.updateCheck : undefined
      next.update = normalizeUpdateSettings(raw.update, legacyUpdateCheck)
      updateMigrated = !isPlainObject(raw.update) && typeof legacyUpdateCheck === 'boolean'
      next.telemetry = normalizeTelemetryState(raw.telemetry)
      next.experimental = normalizeExperimentalState(raw.experimental)
      next.localModelsDir = normalizeAbsolutePath(raw.localModelsDir) || ''
      next.disabledLocalModels = normalizeDisabledLocalModels(raw.disabledLocalModels)
      next.autoWarmupAssets = typeof raw.autoWarmupAssets === 'boolean' ? raw.autoWarmupAssets : true

      // 私有 Worker 地址（非敏感）：非法值静默丢弃，避免启动时把坏配置当成网络错误。
      const privateWorker = isPlainObject(raw.compute?.privateWorker) ? raw.compute.privateWorker : {}
      const normalizedEndpoint = normalizeWorkerEndpoint(privateWorker.endpointUrl)
      workerEndpointUrl = normalizedEndpoint.ok ? normalizedEndpoint.endpointUrl : ''
      const compute = { ...next.compute }
      delete compute.privateWorker
      next.compute = workerEndpointUrl ? { ...compute, privateWorker: { endpointUrl: workerEndpointUrl } } : compute
      // 商业生图 API 的非敏感字段：未知服务商 / 非法地址逐字段回退，不阻塞启动。
      next.compute = withNormalizedImageApi(next.compute)
      // SaladCloud 凭据 / 档位：非敏感字段同样逐字段回退。
      next.compute = withNormalizedSalad(next.compute)
      // Vast.ai 选机偏好：非敏感字段逐字段回退。
      next.compute = withNormalizedVast(next.compute)
    } else if (raw !== null) {
      log.warn('app-config.json 不是合法 JSON 对象，已回退默认配置')
      workerEndpointUrl = ''
    } else {
      workerEndpointUrl = ''
    }

    const credentials = await readJsonFile(llmCredentialsPath)
    let needsEncryptMigration = false
    if (typeof credentials === 'string') {
      apiKey = credentials.trim()
      needsEncryptMigration = Boolean(secretKey && apiKey)
    } else if (isPlainObject(credentials) && credentials.enc === 'aes-256-gcm') {
      if (secretKey) {
        try {
          apiKey = decryptSecret(credentials, secretKey).trim()
        } catch (error) {
          log.warn('解密 llm.json 失败，已回退为空密钥', String(error?.message ?? error).slice(0, 200))
          apiKey = ''
        }
      } else {
        log.warn('检测到加密的 llm.json，但未提供主密钥，无法读取')
        apiKey = ''
      }
    } else if (isPlainObject(credentials) && typeof credentials.apiKey === 'string') {
      apiKey = credentials.apiKey.trim()
      needsEncryptMigration = Boolean(secretKey && apiKey)
    } else {
      apiKey = ''
    }
    if (needsEncryptMigration) {
      await writeLlmCredentials(apiKey).catch(() => {})
    }

    // 私有 Worker Token：与 LLM Key 同一套加密口径；损坏 / 缺主密钥都按未配置处理。
    const workerCredentials = await readJsonFile(workerCredentialsPath)
    let needsWorkerEncryptMigration = false
    if (typeof workerCredentials === 'string') {
      workerToken = workerCredentials.trim().slice(0, WORKER_TOKEN_MAX_CHARS)
      needsWorkerEncryptMigration = Boolean(secretKey && workerToken)
    } else if (isPlainObject(workerCredentials) && workerCredentials.enc === 'aes-256-gcm') {
      if (secretKey) {
        try {
          workerToken = decryptSecret(workerCredentials, secretKey).trim().slice(0, WORKER_TOKEN_MAX_CHARS)
        } catch (error) {
          log.warn('解密 workers.json 失败，已回退为空 Token', String(error?.message ?? error).slice(0, 200))
          workerToken = ''
        }
      } else {
        log.warn('检测到加密的 workers.json，但未提供主密钥，无法读取')
        workerToken = ''
      }
    } else if (isPlainObject(workerCredentials) && typeof workerCredentials.token === 'string') {
      workerToken = workerCredentials.token.trim().slice(0, WORKER_TOKEN_MAX_CHARS)
      needsWorkerEncryptMigration = Boolean(secretKey && workerToken)
    } else {
      workerToken = ''
    }
    if (needsWorkerEncryptMigration) {
      await writeWorkerCredentials(workerToken).catch(() => {})
    }

    // 商业生图 API Key：按服务商映射保存；损坏 / 缺主密钥都按「该服务商未配置」处理。
    const imageApiCredentials = await readJsonFile(imageApiCredentialsPath)
    let needsImageApiEncryptMigration = false
    if (typeof imageApiCredentials === 'string') {
      try {
        imageApiKeys = normalizeImageApiKeys(JSON.parse(imageApiCredentials))
        needsImageApiEncryptMigration = Boolean(secretKey && Object.keys(imageApiKeys).length > 0)
      } catch {
        imageApiKeys = {}
      }
    } else if (isPlainObject(imageApiCredentials) && imageApiCredentials.enc === 'aes-256-gcm') {
      if (secretKey) {
        try {
          imageApiKeys = normalizeImageApiKeys(JSON.parse(decryptSecret(imageApiCredentials, secretKey)))
        } catch (error) {
          log.warn('解密 image-api.json 失败，已回退为未配置', String(error?.message ?? error).slice(0, 200))
          imageApiKeys = {}
        }
      } else {
        log.warn('检测到加密的 image-api.json，但未提供主密钥，无法读取')
        imageApiKeys = {}
      }
    } else if (isPlainObject(imageApiCredentials) && isPlainObject(imageApiCredentials.keys)) {
      imageApiKeys = normalizeImageApiKeys(imageApiCredentials.keys)
      needsImageApiEncryptMigration = Boolean(secretKey && Object.keys(imageApiKeys).length > 0)
    } else {
      imageApiKeys = {}
    }
    if (needsImageApiEncryptMigration) {
      await writeImageApiCredentials(imageApiKeys).catch(() => {})
    }

    // Salad API Key：单值加密凭据；损坏 / 缺主密钥都按未配置处理。
    const saladCredentials = await readJsonFile(saladCredentialsPath)
    let needsSaladEncryptMigration = false
    if (typeof saladCredentials === 'string') {
      saladApiKey = saladCredentials.trim().slice(0, SALAD.apiKeyMaxChars)
      needsSaladEncryptMigration = Boolean(secretKey && saladApiKey)
    } else if (isPlainObject(saladCredentials) && saladCredentials.enc === 'aes-256-gcm') {
      if (secretKey) {
        try {
          saladApiKey = decryptSecret(saladCredentials, secretKey).trim().slice(0, SALAD.apiKeyMaxChars)
        } catch (error) {
          log.warn('解密 salad.json 失败，已回退为空 Key', String(error?.message ?? error).slice(0, 200))
          saladApiKey = ''
        }
      } else {
        log.warn('检测到加密的 salad.json，但未提供主密钥，无法读取')
        saladApiKey = ''
      }
    } else if (isPlainObject(saladCredentials) && typeof saladCredentials.apiKey === 'string') {
      saladApiKey = saladCredentials.apiKey.trim().slice(0, SALAD.apiKeyMaxChars)
      needsSaladEncryptMigration = Boolean(secretKey && saladApiKey)
    } else {
      saladApiKey = ''
    }
    if (needsSaladEncryptMigration) {
      await writeSaladCredentials(saladApiKey).catch(() => {})
    }

    // Vast API Key：单值加密凭据；损坏 / 缺主密钥都按未配置处理。
    const vastCredentials = await readJsonFile(vastCredentialsPath)
    let needsVastEncryptMigration = false
    if (typeof vastCredentials === 'string') {
      vastApiKey = vastCredentials.trim().slice(0, VAST.apiKeyMaxChars)
      needsVastEncryptMigration = Boolean(secretKey && vastApiKey)
    } else if (isPlainObject(vastCredentials) && vastCredentials.enc === 'aes-256-gcm') {
      if (secretKey) {
        try {
          vastApiKey = decryptSecret(vastCredentials, secretKey).trim().slice(0, VAST.apiKeyMaxChars)
        } catch (error) {
          log.warn('解密 vast.json 失败，已回退为空 Key', String(error?.message ?? error).slice(0, 200))
          vastApiKey = ''
        }
      } else {
        log.warn('检测到加密的 vast.json，但未提供主密钥，无法读取')
        vastApiKey = ''
      }
    } else if (isPlainObject(vastCredentials) && typeof vastCredentials.apiKey === 'string') {
      vastApiKey = vastCredentials.apiKey.trim().slice(0, VAST.apiKeyMaxChars)
      needsVastEncryptMigration = Boolean(secretKey && vastApiKey)
    } else {
      vastApiKey = ''
    }
    if (needsVastEncryptMigration) {
      await writeVastCredentials(vastApiKey).catch(() => {})
    }

    let telemetryInitialized = false
    if (!next.telemetry.installId) {
      next.telemetry = { ...next.telemetry, installId: randomUUID() }
      telemetryInitialized = true
    }

    state = next
    loaded = true
    if (updateMigrated || telemetryInitialized) {
      // 旧 compute.updateCheck 迁移或首次生成匿名 installId：写回一次配置。
      await writeConfig(next).catch((error) => {
        log.warn('写回全局配置失败（下次启动重试）', String(error?.message ?? error).slice(0, 200))
      })
    }
    // 尽力收紧权限（Windows 上 chmod 基本无效，但不影响使用）。
    await chmod(root, 0o700).catch(() => {})
    await chmod(configPath, 0o600).catch(() => {})
    await chmod(llmCredentialsPath, 0o600).catch(() => {})
    await chmod(workerCredentialsPath, 0o600).catch(() => {})
    await chmod(imageApiCredentialsPath, 0o600).catch(() => {})
    await chmod(saladCredentialsPath, 0o600).catch(() => {})
    await chmod(vastCredentialsPath, 0o600).catch(() => {})
    return api
  }

  /** 对外脱敏摘要：地址 + 是否已保存 Token；Token 原文永不离开进程。 */
  function workerView() {
    return { endpointUrl: workerEndpointUrl, tokenConfigured: Boolean(workerToken) }
  }

  const ready = load().catch((error) => {
    log.warn('读取全局配置失败，已回退默认配置', String(error?.message ?? error).slice(0, 300))
    loaded = true
    return api
  })

  const api = {
    root,
    configPath,
    credentialsDir,
    llmCredentialsPath,
    workerCredentialsPath,
    imageApiCredentialsPath,
    saladCredentialsPath,
    vastCredentialsPath,

    whenReady() {
      return ready
    },

    /** 内部完整 LLM 配置（含 apiKey，仅进程内使用；对外视图见 publicSettingsView）。 */
    getLlmConfig() {
      return { ...state.llm, apiKey }
    },

    /** 内部完整 Worker 配置（含 token，仅 provider 使用；对外视图见 publicWorkerView）。 */
    getWorkerConfig() {
      return { endpointUrl: workerEndpointUrl, token: workerToken, tokenConfigured: Boolean(workerToken) }
    },

    /**
     * 内部完整生图 API 配置（含当前服务商的 Key，仅 provider / JobQueue 使用）。
     *
     * 返回的是「当前生效服务商」的 Key：切换服务商后不会误用上一家的凭据。
     */
    getImageApiConfig() {
      const config = normalizeImageApiState(state.compute?.imageApi)
      return {
        vendor: config.vendor,
        model: config.model,
        baseUrl: config.baseUrl,
        customBaseUrl: config.customBaseUrl,
        customModel: config.customModel,
        apiKey: imageApiKeys[config.vendor] ?? '',
        keys: { ...imageApiKeys },
      }
    },

    /** 内部完整 Salad 配置（含 API Key，仅 Provider / 探测路由使用）。 */
    getSaladConfig() {
      const config = normalizeSaladState(state.compute?.salad)
      return { ...config, apiKey: saladApiKey, hasApiKey: Boolean(saladApiKey) }
    },

    /** 内部完整 Vast 配置（含 API Key，仅 Provider / 预览路由使用）。 */
    getVastConfig() {
      const config = normalizeVastState(state.compute?.vast)
      return { ...config, apiKey: vastApiKey, hasApiKey: Boolean(vastApiKey) }
    },

    /** 对外脱敏摘要：服务商 / 模型 / 端点 + 是否有 Key；Key 原文永不离开进程。 */
    publicImageView() {
      const config = normalizeImageApiState(state.compute?.imageApi)
      return {
        vendor: config.vendor,
        model: config.model,
        baseUrl: config.baseUrl,
        customBaseUrl: config.customBaseUrl,
        customModel: config.customModel,
        hasApiKey: Boolean(imageApiKeys[config.vendor]),
        apiKeysConfigured: Object.keys(imageApiKeys),
      }
    },

    /** 对外脱敏摘要：组织 / 项目 / 档位 + 是否已有 Key；Key 原文永不离开进程。 */
    publicSaladView() {
      return { ...normalizeSaladState(state.compute?.salad), hasApiKey: Boolean(saladApiKey) }
    },

    /** 对外脱敏摘要：偏好 / 预算 / 使用方式 + 是否已有 Key；Key 原文永不离开进程。 */
    publicVastView() {
      return { ...normalizeVastState(state.compute?.vast), hasApiKey: Boolean(vastApiKey) }
    },

    /** 对外脱敏摘要：只回地址与 tokenConfigured。 */
    publicWorkerView() {
      return workerView()
    },

    getUi() {
      return { ...state.ui }
    },

    getWorkspace() {
      return { current: state.workspace.current, recent: [...state.workspace.recent] }
    },

    getCompute() {
      return { ...state.compute }
    },

    /** 更新配置（updateCheck / autoHotUpdate / updateSource / updateMirrorUrl）。 */
    getUpdate() {
      return { ...state.update }
    },

    /** 遥测配置（含匿名 installId，仅服务端进程内使用；公开视图只返回 enabled）。 */
    getTelemetry() {
      return { ...state.telemetry }
    },

    /** 自定义本机端侧模型目录（空串表示跟随应用数据目录 `<root>/models`）。 */
    getLocalModelsDir() {
      return state.localModelsDir || ''
    },

    /** 用户手动停用的本机端侧模型 id 列表。 */
    getDisabledLocalModels() {
      return [...(state.disabledLocalModels || [])]
    },

    /** 是否允许空闲时后台静默预热常用组件（默认开启）。 */
    getAutoWarmupAssets() {
      return state.autoWarmupAssets !== false
    },

    /** 切换指定本机模型启用状态并持久化到 app-config.json。 */
    setLocalModelEnabled(id, enabled) {
      return serialize(async () => {
        const toggled = applyLocalModelToggle(state.disabledLocalModels, id, enabled)
        if (!toggled.ok) return toggled
        if (!toggled.changed) return { ok: true, disabledLocalModels: toggled.disabledLocalModels }
        const nextList = toggled.disabledLocalModels
        const next = cloneState(state, { disabledLocalModels: nextList })
        try {
          await writeConfig(next)
        } catch (error) {
          log.warn('保存本机模型开关失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        return { ok: true, disabledLocalModels: nextList }
      })
    },

    /** 保存自定义本机模型目录（空串恢复默认；非空必须为绝对路径并确保目录可创建）。 */
    saveLocalModelsDir(rawDir) {
      return serialize(async () => {
        const normalized = normalizeLocalModelsDir(rawDir)
        if (!normalized.ok) return normalized
        const nextDir = normalized.dir
        if (nextDir) {
          try {
            await mkdir(nextDir, { recursive: true })
          } catch (error) {
            return {
              ok: false,
              code: 'invalid_request',
              message: `本机模型目录无法创建或不可访问：${String(error?.message ?? error).slice(0, 200)}`,
            }
          }
        }
        if (nextDir === (state.localModelsDir || '')) return { ok: true, dir: nextDir }
        const next = cloneState(state, { localModelsDir: nextDir })
        try {
          await writeConfig(next)
        } catch (error) {
          log.warn('保存本机模型目录失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        return { ok: true, dir: nextDir }
      })
    },

    /** 对外脱敏视图：只回 hasApiKey / apiKeySource，绝不回 Key 原文。 */
    publicSettingsView() {
      // Provider 直接透传：枚举与展示元数据由 shared/llm-providers.js 单源维护，
      // 前端不再把 deepseek / kimi 等折算成 custom（那会让设置界面回显错误的服务商）。
      // configured 与运行时 isLlmConfigured 同一口径（baseUrl + model + 是否需要 Key）。
      const normalized = normalizeLlmConfig({ ...state.llm, apiKey })
      return {
        ui: { ...state.ui },
        onboarding: { ...state.onboarding },
        llm: {
          provider: normalized.provider,
          baseUrl: state.llm.baseUrl,
          model: state.llm.model,
          hasApiKey: Boolean(apiKey),
          apiKeySource: apiKey ? 'settings' : 'none',
          reasoningEffort: state.llm.reasoningEffort,
          // 对外视图的 provider 元数据与运行期同一份来源（前端不再硬编码白名单）。
          providers: publicLlmProviders(),
          configured: normalized.configured,
        },
        update: { ...state.update },
        telemetry: {
          enabled: state.telemetry.enabled !== false,
          // 生效状态：偏好开启但运行形态不上报时（开发态 / 测试）为 false。
          active: state.telemetry.enabled !== false && !telemetryUploadSuppressed,
        },
        experimental: { ...state.experimental },
        autoWarmupAssets: state.autoWarmupAssets !== false,
        worker: workerView(),
        // 商业生图 API：只回服务商 / 模型 / 端点与「是否已配置 Key」，不回 Key 原文。
        imageApi: api.publicImageView(),
        // SaladCloud：只回组织 / 项目 / 档位与「是否已配置 Key」。
        salad: api.publicSaladView(),
        // Vast.ai：只回选机偏好 / 预算 / 使用方式与「是否已配置 Key」。
        vast: api.publicVastView(),
      }
    },

    /**
     * 合并保存界面 / LLM 设置（白名单字段：ui、llm、clearLlmApiKey）。
     * 工作区切换由 WorkspaceManager 负责，本方法只写全局配置文件。
     *
     * @param {object} patch
     * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
     */
    saveSettings(patch) {
      return serialize(async () => {
        const applied = applyPreferencesPatch(cloneState(state), apiKey, patch)
        if (!applied.ok) return applied
        if (!applied.configDirty && !applied.credentialsDirty) return { ok: true }
        try {
          if (applied.credentialsDirty) await writeLlmCredentials(applied.nextApiKey)
          if (applied.configDirty) await writeConfig(applied.next)
        } catch (error) {
          log.warn('保存全局配置失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = applied.next
        apiKey = applied.nextApiKey
        return { ok: true }
      })
    },

    /**
     * 保存私有 Worker 连接配置（M3.1）：
     *  - `endpointUrl` 为空串表示清除；非空必须通过 worker-url 的 HTTPS / 凭据校验；
     *  - `token` 非空才更新，空串表示保持不变；`clearToken: true` 显式清除；
     *  - 地址写 app-config.compute.privateWorker，Token 写 credentials/workers.json（加密）。
     *
     * @param {{ endpointUrl?: string, token?: string, clearToken?: boolean }} patch
     * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
     */
    saveWorkerSettings(patch) {
      return serialize(async () => {
        const applied = applyWorkerSettingsPatch({
          endpointUrl: workerEndpointUrl,
          token: workerToken,
          patch,
        })
        if (!applied.ok) return applied
        if (!applied.configDirty && !applied.credentialsDirty) return { ok: true }

        const next = { ...state, compute: { ...state.compute } }
        if (applied.endpointUrl) next.compute.privateWorker = { endpointUrl: applied.endpointUrl }
        else delete next.compute.privateWorker
        try {
          if (applied.credentialsDirty) await writeWorkerCredentials(applied.token)
          if (applied.configDirty) await writeConfig(next)
        } catch (error) {
          log.warn('保存私有 Worker 配置失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        workerEndpointUrl = applied.endpointUrl
        workerToken = applied.token
        return { ok: true }
      })
    },

    /**
     * 保存商业生图 API 配置（M3.5 Phase A）。
     *
     *  - `vendor`：必须是 `shared/image-providers.js` 登记的服务商；切换后模型回到该服务商默认项；
     *  - `model`：模型 id（自定义端点允许任意非空值）；
     *  - `baseUrl`：空串表示使用服务商默认端点；非空必须是 https（回环 http 仅开发态）；
     *  - `apiKey`：留空表示保持不变；`clearApiKey: true` 清除当前服务商的 Key
     *    （key 按服务商分仓，切回上一家仍可用）。
     *
     * @param {{ vendor?: string, model?: string, baseUrl?: string, apiKey?: string, clearApiKey?: boolean }} patch
     * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
     */
    saveImageApiSettings(patch) {
      return serialize(async () => {
        const applied = applyImageApiSettingsPatch({
          current: state.compute?.imageApi,
          keys: imageApiKeys,
          patch,
          allowInsecure: process.env.AIGC_STUDIO_IMAGE_API_DEV === '1',
        })
        if (!applied.ok) return applied
        if (!applied.configDirty && !applied.credentialsDirty) return { ok: true }

        const next = {
          ...state,
          compute: {
            ...state.compute,
            imageApi: applied.value,
          },
        }
        try {
          if (applied.credentialsDirty) await writeImageApiCredentials(applied.keys)
          if (applied.configDirty) await writeConfig(next)
        } catch (error) {
          log.warn('保存商业生图 API 配置失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        imageApiKeys = applied.keys
        return { ok: true }
      })
    },

    /**
     * 保存 SaladCloud 连接配置（M3.6）。
     *
     * - `org` / `project`：小写字母开头，仅 a-z / 0-9 / -；project 留空回退 `default`；
     * - `tier`：high / medium / low / batch；
     * - `apiKey`：留空表示保持不变；`clearApiKey: true` 删除加密凭据；
     * - API Key 只写 credentials/salad.json，非敏感字段写 app-config.compute.salad。
     *
     * @param {{ org?: string, project?: string, tier?: string, apiKey?: string, clearApiKey?: boolean }} patch
     * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
     */
    saveSaladSettings(patch) {
      return serialize(async () => {
        const applied = applySaladSettingsPatch({
          current: state.compute?.salad,
          apiKey: saladApiKey,
          patch,
        })
        if (!applied.ok) return applied
        if (!applied.configDirty && !applied.credentialsDirty) return { ok: true }

        const next = {
          ...state,
          compute: { ...state.compute, salad: applied.value },
        }
        try {
          if (applied.credentialsDirty) await writeSaladCredentials(applied.apiKey)
          if (applied.configDirty) await writeConfig(next)
        } catch (error) {
          log.warn('保存 Salad 配置失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        saladApiKey = applied.apiKey
        return { ok: true }
      })
    },

    /**
     * 保存 Vast.ai 选机配置（M3.7）。
     *
     * - `preference` / `sessionMode` / `maxHourlyBudget` / `minReliability`：写 app-config.compute.vast；
     * - `apiKey`：留空保持；`clearApiKey: true` 删除加密凭据；
     * - API Key 只写 credentials/vast.json，非敏感字段写 app-config.compute.vast。
     *
     * @param {{ preference?: string, sessionMode?: string, maxHourlyBudget?: number,
     *   minReliability?: number, apiKey?: string, clearApiKey?: boolean }} patch
     */
    saveVastSettings(patch) {
      return serialize(async () => {
        const applied = applyVastSettingsPatch({
          current: state.compute?.vast,
          apiKey: vastApiKey,
          patch,
        })
        if (!applied.ok) return applied
        if (!applied.configDirty && !applied.credentialsDirty) return { ok: true }

        const next = {
          ...state,
          compute: { ...state.compute, vast: applied.value },
        }
        try {
          if (applied.credentialsDirty) await writeVastCredentials(applied.apiKey)
          if (applied.configDirty) await writeConfig(next)
        } catch (error) {
          log.warn('保存 Vast 配置失败', String(error?.message ?? error).slice(0, 300))
          return { ok: false, code: 'internal_error', message: '设置保存失败，请检查应用数据目录权限' }
        }
        state = next
        vastApiKey = applied.apiKey
        return { ok: true }
      })
    },

    /**
     * 保存工作区状态（由 WorkspaceManager 在切换工作区时调用）。
     *
     * @param {{ current?: string | null, recent?: string[] }} workspace
     */
    setWorkspace(workspace) {
      return serialize(async () => {
        const next = cloneState(state, { workspace: normalizeWorkspaceState(workspace) })
        await writeConfig(next)
        state = next
        return api.getWorkspace()
      })
    },

    /** 是否已从磁盘加载完成（诊断/测试用）。 */
    get loaded() {
      return loaded
    },
  }

  return api
}
