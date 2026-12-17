/**
 * 异常指引：错误码 → 卡片类型、详情摘要与可执行动作所需的常量。
 *
 * 放在 logic/ 里是为了让 check-client-logic 能脱离 React 覆盖全部错误码；
 * GuidanceCard 只负责画。
 */

/** Kaggle 设置页：直接落到 API token 区域，而不是泛设置首页。 */
export const KAGGLE_SETTINGS_URL = 'https://www.kaggle.com/settings/api'
/** Kaggle 账户设置首页：GPU 加速器与手机号验证都在这一页。 */
export const KAGGLE_ACCOUNT_URL = 'https://www.kaggle.com/settings'
/** 本地未安装 kaggle CLI 时给出的安装命令（与 README / probes notes 一致）。 */
export const KAGGLE_INSTALL_COMMAND = 'pip install -U kaggle'
/**
 * kaggle CLI 2.x 的登录命令：跑一次完成 OAuth 授权，把凭据写入
 * `%USERPROFILE%\.kaggle\credentials.json`（含 refresh_token，过期可自动续期）。
 */
export const KAGGLE_LOGIN_COMMAND = 'kaggle auth login'
/**
 * Windows 下的 Kaggle 凭据文件位置（三个口径互不替代，卡片上要同时说清）：
 *  - credentials.json：kaggle auth login 写入的 OAuth 凭据，主路径；
 *  - access_token：Kaggle 网页端手动生成的 API Token，可直接保存使用；
 *  - kaggle.json：旧版 CLI / 手动 API Token 的兼容位置，仍然有效。
 *
 * 单独放在常量里而不是字典里：反斜杠在字典源码里会形成转义字面量，
 * 文案改用 {path} / {token} / {legacy} 占位符引用，翻译文本里就不必出现反斜杠。
 */
export const KAGGLE_CREDENTIAL_PATH = '%USERPROFILE%\\.kaggle\\credentials.json'
export const KAGGLE_ACCESS_TOKEN_PATH = '%USERPROFILE%\\.kaggle\\access_token'
export const KAGGLE_LEGACY_CREDENTIAL_PATH = '%USERPROFILE%\\.kaggle\\kaggle.json'
/** Colab OAuth 凭据默认落盘位置。 */
export const COLAB_CREDENTIAL_PATH = '%USERPROFILE%\\.imagen\\colab-credentials.json'
/** Colab 网页端入口：用于检查或手动停止残留的运行时会话。 */
export const COLAB_WEB_URL = 'https://colab.research.google.com/'

/** 会话级错误：可以「重新唤醒」。 */
const SESSION_CODES = new Set([
  'push_failed',
  'queue_timeout',
  'tunnel_timeout',
  'health_failed',
  'remote_error',
  'session_error',
  'session_timeout',
  'session_absent',
  'disposed',
  // 私有 Worker：连接层失败都可以修好配置后「重新连接」，归入会话卡片。
  'worker_unreachable',
  'worker_unauthorized',
  'protocol_mismatch',
  'capability_missing',
  'api_rate_limited',
  'quota_exceeded',
  'provider_network_error',
  'instance_allocation_failed',
  'script_build_failed',
  'script_push_failed',
  'slug_conflict',
  'remote_start_failed',
  'remote_start_timeout',
  'dependency_install_failed',
  'dependency_install_timeout',
  'cleanup_failed',
  'tunnel_unreachable',
  'missing_runtime',
  'sd_server_crash',
  'device_probe_failed',
])

/** 生成级错误：可以沿用原参数「重试一次」。 */
const GENERATION_CODES = new Set([
  'generation_failed',
  'generate_failed',
  'local_model_prepare_failed',
  'generate_timeout',
  'load_failed',
  'invalid_request',
  'empty_result',
  'invalid_prompt',
  'queue_full',
  'warming',
])

/**
 * 客户端网络层错误：页面根本没拿到宿主响应（浏览器原文是 "Failed to fetch"）。
 *
 * 这类错误由 Host 状态轮询自动重试，界面不该把浏览器英文原文抛给用户，
 * 也不该沿用「操作没有完成」这种什么都说明不了的兜底文案。
 */
const CONNECTION_CODES = new Set(['network'])

/** 是否属于「连不上本地服务」这类客户端网络错误。 */
export function isConnectionCode(code) {
  return CONNECTION_CODES.has(code)
}

/**
 * 错误码 → 指引卡类型。
 * - ''：不弹卡（没有错误，或纯本地校验错误）
 * - oom / sleep / closed / cli / auth / network / session / generate / generic
 */
export function guidanceKindOf(code) {
  if (!code) return ''
  if (code === 'need_prompt') return ''
  if (code === 'oom') return 'oom'
  // 会话自然结束（闲置退出）与用户主动关机要分开：原因不同，动作都是重新唤醒。
  if (code === 'session_ended') return 'sleep'
  if (code === 'stopped') return 'closed'
  if (code === 'cli_missing') return 'cli'
  if (code === 'auth_required' || code === 'credentials_invalid') return 'auth'
  // 远端容器没拿到 GPU 与「生成失败重试」是两件事：重试只会再消耗一次排队，
  // 正确动作是去 Kaggle 账户设置开启 GPU / 完成手机号验证后再唤醒。
  if (code === 'gpu_unavailable') return 'gpu'
  // 受限模型（gated repo）：不是网络或参数问题，重试不会变好；
  // 先同意 Hugging Face 许可并配置有访问权限的 Token。
  if (code === 'model_gated') return 'gated'
  if (['local_model_missing', 'model_load_failed', 'model_unregistered', 'insufficient_disk', 'disk_probe_failed', 'gpu_not_detected', 'path_permission_denied'].includes(code)) return 'local-model'
  if (CONNECTION_CODES.has(code)) return 'network'
  if (SESSION_CODES.has(code)) return 'session'
  if (GENERATION_CODES.has(code)) return 'generate'
  return 'generic'
}

/** 必须留在顶部横幅的全局阻塞/环境前置指引（其余降级为右上角轻量通知）。 */
const BANNER_KINDS = new Set(['auth', 'cli', 'gpu', 'gated', 'network', 'session', 'local-model'])

/**
 * 指引展示通道分流：
 * - 'banner'：阻塞主流程或需要较长交互（登录授权、命令行配置、GPU 权限、网络中断、会话异常），
 *   留在顶部横幅；
 * - 'toast'：局部可恢复/一次性提醒（显存不足、单次生成失败、休眠/关闭提示、通用失败），
 *   落到右上角通知，不挤压工作区。
 * - ''：无指引。
 */
export function guidanceSurfaceOf(kind) {
  if (!kind) return ''
  return BANNER_KINDS.has(kind) ? 'banner' : 'toast'
}

/** 硬错误类别：横幅用红色窄条；其余（环境前置、状态提示）用琥珀窄条。 */
const ERROR_TONE_KINDS = new Set(['oom', 'session', 'network', 'generate', 'generic'])

/**
 * 指引卡的语义色调：只决定横幅左缘那条 2px 窄条的颜色，不改变布局与动作。
 * 配色立场见 tokens.css——语义色以小圆点或窄条出现，不做大面积色底。
 */
export function guidanceToneOf(kind) {
  if (!kind) return ''
  return ERROR_TONE_KINDS.has(kind) ? 'error' : 'warn'
}

/** 折叠空白并截断，避免日志尾巴把卡片撑坏。 */
export function shortText(value, max = 240) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * 指引卡详情：本地错误 → 会话错误 → 焦点任务错误 → 会话说明，取第一个可读的。
 * 只回原文，不拼文案，方便单测与在不同位置复用。
 */
export function guidanceDetailOf(input) {
  const source = input || {}
  const session = source.session || null
  const job = source.job || null
  const candidates = [
    source.error && source.error.message,
    session && session.error && session.error.message,
    job && job.error && job.error.message,
    session && session.detail,
  ]
  for (const candidate of candidates) {
    const text = shortText(candidate)
    if (text) return text
  }
  return ''
}

/**
 * 指引卡唯一键：带上错误来源标识（local / session / job），避免不同任务撞车，
 * 也让持久化已关闭记录在刷新 / 热更新后能精准屏蔽同一条历史失败。
 */
export function guidanceKeyOf(input = {}) {
  const code = typeof input.code === 'string' ? input.code.trim() : ''
  if (!code) return ''
  const detail = typeof input.detail === 'string' ? input.detail : ''
  const error = input.error && typeof input.error === 'object' ? input.error : null
  if (error && error.code) {
    const seq = error.id ?? ''
    return `local:${code}|${detail}|${seq}`
  }
  const session = input.session && typeof input.session === 'object' ? input.session : null
  if (session && session.error && session.error.code === code) {
    const stamp = session.startedAt || session.kernelId || ''
    return `session:${code}|${detail}|${session.provider || ''}|${stamp}`
  }
  const job = input.job && typeof input.job === 'object' ? input.job : null
  if (job && job.status === 'failed' && job.error && job.error.code) {
    return `job:${job.id || ''}|${code}|${detail}`
  }
  return `${code}|${detail}`
}
