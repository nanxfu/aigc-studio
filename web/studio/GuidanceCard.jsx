/**
 * 异常指引卡：把错误码翻译成一句人话 + 可执行的下一步。
 *
 * - 详情行来自 Host 的 error.message / session.detail / job.error.message；
 * - 每类卡片都有明确的动作：重置参数 / 重新唤醒 / 打开账户设置（Kaggle）/ 换一档 Colab GPU /
 *   复制安装命令 / 按原参数重试 / 关闭；
 * - 会话、网络、生成、通用、鉴权五类卡片多给两个次级动作（不抢主操作的实心样式）：
 *   「查看日志」打开运行日志抽屉，「复制诊断信息」现场拉 /state 与 /logs 后拼纯文本，
 *   远端日志拉取失败也照样给出状态段；
 * - 「关闭」只是本地收起，不改变 Host 状态。
 *
 * 直连模式（`/state.kaggleTransport === 'direct'`）：
 *   `cli_missing` 与 `auth_required` 两类卡片合并成一张「登录 Kaggle」卡——直连不依赖本机
 *   kaggle CLI，主操作改为发起内置 OAuth 登录；进行中显示等待提示与取消，manual 模式给出
 *   可复制的授权链接与授权码输入框；失败/取消都回到可重新发起。CLI 模式行为保持不变。
 *
 * 排队超时（`queue_timeout`，45 分钟硬超时）已收敛为单一动作：主按钮「换新实例重排」
 * （forceNew + replace，Host 删除排不上的旧 Kernel 后重新推送），次级只留「查看日志」
 * 与「关闭」。旧版的「继续等待当前队列」「打开 Kaggle Kernel」已删除——继续等待说明
 * 这条排队确实卡住了，去 Kaggle 网页也不会自己变好。
 *
 * 接收 { t, guidance, compute, actions, ui } 领域对象。
 */

import { VERSION } from '../../shared/contract.js'

import { Icon } from './icons.jsx'
import { useDiagnosticsSnapshotMutation } from '../query/useDiagnosticsQuery.ts'
import {
  COLAB_WEB_URL,
  KAGGLE_ACCESS_TOKEN_PATH,
  KAGGLE_ACCOUNT_URL,
  KAGGLE_CREDENTIAL_PATH,
  KAGGLE_INSTALL_COMMAND,
  KAGGLE_LEGACY_CREDENTIAL_PATH,
  KAGGLE_LOGIN_COMMAND,
  KAGGLE_SETTINGS_URL,
} from '../logic/guidance.js'
import { formatText } from '../logic/format.js'
import { buildDiagnostics, readLogsPayload } from '../logic/logs.js'
import { guidanceToneOf } from '../logic/guidance.js'
import { providerText, sessionProviderOf } from '../logic/status.js'
import { DirectLoginCard } from './guidance/DirectLoginCard.jsx'

/** 带「查看日志 / 复制诊断信息」次级动作的报错类别。 */
const SECONDARY_KINDS = new Set(['session', 'network', 'generate', 'generic', 'auth', 'gpu', 'gated'])

export function GuidanceCard(props) {
  const { t, guidance, compute, actions, ui } = props
  const { kind, code: errorCode, detail, dismiss } = guidance
  const { resetToSafe, retryFocusedJob } = actions
  const { startSession, requeueSession, runProbe, retryHost } = compute
  const { copyInstallCommand, copyText, openLogs, openSettings } = ui
  const diagnostics = useDiagnosticsSnapshotMutation()
  // 直连模式的登录会话由组合层的 useKaggleLogin / useColabLogin 管理，卡片只负责展示与转发动作。
  const directMode = compute && compute.kaggleTransport === 'direct'
  const login = compute && compute.kaggleLogin ? compute.kaggleLogin : null
  // 指引文案按「会话实际所在来源」取措辞：Colab 没有「手机号绑定的 Kaggle 账号 / 排不上的 Kernel」，
  // 对应动作是「换一档 Colab GPU / 重新申请实例」，不能把用户支到 Kaggle 设置页。
  // 设置切到 Colab 但旧会话仍在 Kaggle 时，报错描述的是那个会话，所以会话事实优先。
  const provider = sessionProviderOf(compute && compute.session, compute && compute.provider)
  const colabProvider = provider === 'colab'
  const colabLogin = compute && compute.colabLogin ? compute.colabLogin : null
  const isQueueTimeout = kind === 'session' && errorCode === 'queue_timeout'
  const isProtocolMismatch = kind === 'session' && errorCode === 'protocol_mismatch'
  const sessionError = compute && compute.session && compute.session.error ? compute.session.error : null
  const workerUpgradeCommand =
    (sessionError && typeof sessionError.upgradeCommand === 'string' && sessionError.upgradeCommand) ||
    'git pull && pip install -r worker/requirements-gpu.txt'
  // 受限模型指引：只有当焦点任务本身因 model_gated 失败时才取它的 presetId；
  // 否则优先取本地预检拦下的目标预设 / 当前表单预设，避免错指到上一张已成功的无关任务。
  const focusedGatedPresetId = (
    compute
    && compute.focusedJob
    && compute.focusedJob.status === 'failed'
    && compute.focusedJob.error
    && compute.focusedJob.error.code === 'model_gated'
    && compute.focusedJob.presetId
  ) || ''
  const gatedPresetId = focusedGatedPresetId
    || (compute && compute.gatedPresetId)
    || (compute && compute.activePresetId)
    || (compute && compute.form && compute.form.presetId)
    || ''
  const gatedPreset = compute && Array.isArray(compute.presets)
    ? compute.presets.find((item) => item && item.id === gatedPresetId)
    : null
  const gatedRepo = gatedPreset && typeof gatedPreset.repo === 'string'
    ? gatedPreset.repo.split(' + ')[0].trim()
    : ''
  const gatedUrl = gatedRepo ? `https://huggingface.co/${gatedRepo}` : 'https://huggingface.co/settings/tokens'
  if (!kind) return null
  if (colabProvider && colabLogin && kind === 'auth') {
    return (
      <DirectLoginCard
        t={t}
        provider="colab"
        login={colabLogin}
        onRetry={startSession}
        copyText={copyText}
        openLogs={openLogs}
        dismiss={dismiss}
        detail={detail}
      />
    )
  }
  if (directMode && login && (kind === 'auth' || kind === 'cli')) {
    return (
      <DirectLoginCard
        t={t}
        login={login}
        runProbe={runProbe}
        copyText={copyText}
        openLogs={openLogs}
        dismiss={dismiss}
        detail={detail}
      />
    )
  }

  const cards = {
    'local-model': {
      title: t('studio.guidance.localModel.title'),
      note: t('studio.guidance.localModel.hint'),
      actions: [{ key: 'download', label: t('studio.compute.localGpu.openModels'), run: async () => {
        const failedJob = compute.focusedJob?.error?.code === 'local_model_missing' ? compute.focusedJob : null
        const presetId = failedJob?.presetId || compute.session?.presetId || compute.activePresetId
        if (compute.provider !== 'local-gpu' && compute.switchProvider && !await compute.switchProvider('local-gpu')) return
        ui.openModelPicker?.(presetId, failedJob?.variantId || compute.session?.variantId)
      } }],
    },
    oom: {
      title: t('studio.guidance.oom.title'),
      actions: [{ key: 'reset', label: t('studio.guidance.oom.action'), run: resetToSafe }],
    },
    sleep: {
      title: t('studio.guidance.sleep.title'),
      actions: [{ key: 'wake', label: t('studio.guidance.sleep.action'), run: startSession }],
    },
    closed: {
      title: t('studio.guidance.closed.title'),
      actions: [{
        key: 'connect',
        label: providerText(t, 'studio.guidance.sleep.action', provider),
        run: startSession,
      }],
    },
    // 连不上本地服务：宿主轮询会自动重试，这里给一个「重试」让用户能立刻拉一次状态。
    network: {
      title: t('studio.guidance.network.title'),
      actions: [{ key: 'retry', label: t('studio.guidance.network.action'), run: retryHost }],
    },
    auth: {
      title: t('studio.guidance.auth.title'),
      // 新版 CLI 一条命令就完成 OAuth 授权，比让用户手动改文件少两步；
      // 凭据位置与网页 Token / 旧版 kaggle.json 的兼容口径都由常量提供。
      command: KAGGLE_LOGIN_COMMAND,
      note: formatText(t('studio.guidance.auth.credentialHint'), {
        path: KAGGLE_CREDENTIAL_PATH,
        token: KAGGLE_ACCESS_TOKEN_PATH,
        legacy: KAGGLE_LEGACY_CREDENTIAL_PATH,
      }),
      actions: [
        { key: 'settings', label: t('studio.guidance.auth.action'), href: KAGGLE_SETTINGS_URL },
        {
          key: 'copyLogin',
          label: t('studio.guidance.auth.copyLogin'),
          run:
            typeof copyText === 'function'
              ? () => copyText(KAGGLE_LOGIN_COMMAND, 'studio.guidance.auth.copied')
              : undefined,
        },
        { key: 'recheck', label: t('studio.guidance.cli.action'), run: runProbe },
      ],
    },
    cli: {
      title: t('studio.guidance.cli.title'),
      command: KAGGLE_INSTALL_COMMAND,
      note: t('studio.guidance.cli.pathHint'),
      actions: [
        { key: 'copy', label: t('studio.guidance.cli.copy'), run: copyInstallCommand },
        { key: 'recheck', label: t('studio.guidance.cli.action'), run: runProbe },
      ],
    },
    // 远端容器没拿到 GPU：重试或唤醒都救不了。
    // Kaggle 要去账户设置开加速器 / 绑手机号；Colab / Vast / Salad 均应回运行设置调整显卡/预算/筛选条件。
    gpu: {
      title: providerText(t, 'studio.guidance.gpu.title', provider),
      note: providerText(t, 'studio.guidance.gpu.hint', provider),
      actions: [
        colabProvider || provider === 'vast' || provider === 'salad'
          ? {
              key: 'settings',
              label: providerText(t, 'studio.guidance.gpu.action', provider),
              run: typeof openSettings === 'function' ? () => openSettings(null, 'compute') : undefined,
            }
          : { key: 'settings', label: t('studio.guidance.gpu.action'), href: KAGGLE_ACCOUNT_URL },
        { key: 'wake', label: providerText(t, 'studio.guidance.sleep.action', provider), run: startSession },
      ],
    },
    // 受限模型（gated repo）：先在模型页同意许可，再填有访问权限的 Token；
    // 这两步没做完之前，重试只会再次 401。
    gated: {
      title: gatedPreset
        ? formatText(t('studio.guidance.gated.titleModel'), { preset: gatedPreset.label || gatedPreset.id })
        : t('studio.guidance.gated.title'),
      note: t('studio.guidance.gated.hint'),
      actions: [
        { key: 'model', label: t('studio.guidance.gated.action'), href: gatedUrl },
        {
          key: 'token',
          label: t('studio.guidance.gated.token'),
          run: typeof openSettings === 'function' ? () => openSettings(null, 'compute', { field: 'hfToken' }) : undefined,
        },
        { key: 'retry', label: t('studio.guidance.generic.action'), run: retryFocusedJob },
      ],
    },
    session: isQueueTimeout
      ? {
          title: t('studio.guidance.session.title'),
          note: providerText(t, 'studio.guidance.queueTimeout.hint', provider),
          // 硬超时后等待已确定卡住：只给「换新实例重排 / 重新申请实例」一个主操作。
          actions: [
            {
              key: 'requeue',
              label: providerText(t, 'studio.guidance.queueTimeout.requeue', provider),
              run: requeueSession,
            },
          ],
        }
      : isProtocolMismatch
        ? {
            title: t('studio.guidance.protocolMismatch.title'),
            command: workerUpgradeCommand,
            note: t('studio.guidance.protocolMismatch.hint'),
            actions: [
              {
                key: 'copyUpgrade',
                label: t('studio.guidance.protocolMismatch.copy'),
                run:
                  typeof copyText === 'function'
                    ? () => copyText(workerUpgradeCommand, 'studio.guidance.protocolMismatch.copied')
                    : undefined,
              },
              {
                key: 'connect',
                label: providerText(t, 'studio.guidance.sleep.action', provider),
                run: startSession,
              },
            ],
          }
      : {
          title: providerText(t, 'studio.guidance.session.title', provider),
          // Worker 没有「唤醒云端」：修复地址 / Token / 协议后点「连接」即可。
          // 商业 API 则指向设置里的服务商 / Key / 余额，云端没有需要关机的实例。
          note: provider === 'private-worker'
            ? t('studio.guidance.session.workerHint')
            : provider === 'local-gpu'
              ? t('studio.guidance.session.localGpuHint')
              : provider === 'cloud-api'
                ? t('studio.guidance.session.cloudApiHint')
                : colabProvider
                  ? t('studio.guidance.session.colabHint')
                  : undefined,
          actions: [
            {
              key: 'connect',
              label: providerText(t, 'studio.guidance.sleep.action', provider),
              run: startSession,
            },
            ...(colabProvider
              ? [
                  {
                    key: 'settings',
                    label: providerText(t, 'studio.guidance.gpu.action', provider),
                    run: typeof openSettings === 'function' ? () => openSettings(null, 'compute') : undefined,
                  },
                  {
                    key: 'openColab',
                    label: t('studio.guidance.session.openColab'),
                    href: COLAB_WEB_URL,
                  },
                ]
              : []),
          ],
        },
    generate: {
      title: t(errorCode === 'generate_timeout' ? 'studio.guidance.timeout.title' : 'studio.guidance.generic.title'),
      actions: errorCode === 'generate_timeout' ? [] : [{ key: 'retry', label: t('studio.guidance.generic.action'), run: retryFocusedJob }],
    },
    generic: {
      title: t('studio.guidance.other.title'),
      actions: [],
    },
  }
  const card = cards[kind] || cards.generic
  const actionList = card.actions.filter((action) => (action.href ? true : typeof action.run === 'function'))
  const hasSecondary = SECONDARY_KINDS.has(kind)
  // 排队超时的次级动作只留「查看日志」与「关闭」：复制诊断信息在硬超时场景没有信息增量。
  const canCopyDiagnostics = hasSecondary && !isQueueTimeout

  /** 查看日志：交给组合层的 openLogs，稍后关闭时焦点会送回触发元素。 */
  function viewLogs(event) {
    if (typeof openLogs !== 'function') return
    openLogs(event && event.currentTarget ? event.currentTarget : null)
  }

  /**
   * 复制诊断信息：现场拉一次 /state 与 /logs（各一次，不轮询）。
   * 两者都失败时仍用 compute 回退与空日志段拼出可用文本，保证离线也能贴 Issue。
   */
  async function copyDiagnostics() {
    // 两个请求都失败时仍用 compute 回退与空日志段拼出可用文本，保证离线也能贴 Issue。
    const snapshot = await diagnostics.mutateAsync().catch(() => ({
      state: {},
      logs: readLogsPayload(null),
    }))
    const context = snapshot.state
    const payload = snapshot.logs
    const fallbackSession = compute && compute.session ? compute.session : null
    const fallbackProbe = compute && compute.probe ? compute.probe : null
    const text = buildDiagnostics(t, {
      version: context.version || VERSION,
      session: context.session || fallbackSession,
      probe: context.probe || fallbackProbe,
      probeLastGood: context.probeLastGood,
      probeLastGoodAt: context.probeLastGoodAt,
      queue: context.queue,
      lastJob: context.lastJob,
      lines: payload.lines,
      hostLogs: payload.hostLines,
      env: payload.env,
      now: Date.now(),
    })
    if (typeof copyText === 'function') copyText(text, 'studio.logs.copied')
  }

  return (
    <div className={guidanceToneOf(kind) === 'error' ? 'ofs-guidance is-error' : 'ofs-guidance'} role="alert">
      <span className="ofs-guidance-icon">
        <Icon name="alert" size={15} />
      </span>
      <div className="ofs-guidance-body">
        <p className="ofs-guidance-title">{card.title}</p>
        {card.command ? <code className="ofs-guidance-command">{card.command}</code> : null}
        {detail && kind !== 'gated' ? <p className="ofs-guidance-detail" title={detail}>{detail}</p> : null}
        {card.note ? <p className="ofs-guidance-note">{card.note}</p> : null}
        <div className="ofs-guidance-actions">
          {actionList.map((action, index) => (action.href ? (
            <a
              key={action.key}
              className={`ofs-chip${index === 0 ? ' is-on' : ''}`}
              href={action.href}
              target="_blank"
              rel="noreferrer noopener"
            >
              {action.label}
            </a>
          ) : (
            <button
              key={action.key}
              type="button"
              className={`ofs-chip${index === 0 ? ' is-on' : ''}`}
              onClick={action.run}
            >
              {action.label}
            </button>
          )))}
          {hasSecondary ? (
            <button type="button" className="ofs-chip" onClick={viewLogs}>
              {t('studio.guidance.viewLogs')}
            </button>
          ) : null}
          {canCopyDiagnostics ? (
            <button type="button" className="ofs-chip" onClick={copyDiagnostics}>
              {t('studio.guidance.copyDiag')}
            </button>
          ) : null}
          {hasSecondary && typeof ui?.openFeedback === 'function' ? (
            <button
              type="button"
              className="ofs-chip ofs-guidance-feedback"
              onClick={(event) => {
                ui.openFeedback(event.currentTarget, {
                  category: 'bug',
                  provider,
                  presetId: gatedPresetId || compute?.activePresetId || '',
                  sessionState: compute?.session?.state || '',
                  lastErrorCode: errorCode || '',
                  errorKind: kind || '',
                })
              }}
            >
              {t('studio.feedback.reportIssue')}
            </button>
          ) : null}
          {dismiss ? (
            <button type="button" className="ofs-chip" onClick={dismiss}>
              {t('studio.guidance.close')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
