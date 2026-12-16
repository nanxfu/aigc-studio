/**
 * 设置弹窗 →「MCP 接入」页：
 *  - 本机环境自检（Node.js ≥ 20、mcp/server.mjs 路径、runtime.json 活性）；
 *  - 主流 Coding Agent / 桌面客户端一键写入与安全合并（Cursor / Claude Code / Claude Desktop / Windsurf / Antigravity）；
 *  - 标准 JSON 一键复制与外部客户端实时联动动态（最近调用工具与 MCP 任务）。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { normalizeError } from '../../query/errors.ts'
import {
  type McpClientEntry,
  type McpRecentJob,
  type McpStatusPayload,
  useConfigureMcpClientMutation,
  useMcpStatusQuery,
  useRefreshMcpStatusMutation,
} from '../../query/useMcpQueries.ts'
import { Icon } from '../icons.jsx'

export interface SettingsMcpSectionProps {
  t: (key: string, vars?: Record<string, unknown>) => string
  copyText?: ((text: string) => Promise<boolean> | boolean) | null
  showToast?: ((message: string) => void) | null
}

export interface SettingsMcpViewProps extends SettingsMcpSectionProps {
  status: 'loading' | 'error' | 'ready'
  data?: McpStatusPayload | null
  errorMessage?: string
  refreshing?: boolean
  busyClientId?: string
  actionError?: string
  onRetry?: () => void
  onRefresh?: () => void
  onConfigure?: (clientId: string, action: 'install' | 'remove') => void
}

function formatActivityTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

function clientStatusBadgeKey(status: McpClientEntry['status']): string {
  if (status === 'configured') return 'settings.mcp.client.status.configured'
  if (status === 'outdated') return 'settings.mcp.client.status.outdated'
  if (status === 'invalid_json') return 'settings.mcp.client.status.invalidJson'
  return 'settings.mcp.client.status.notConfigured'
}

function jobStatusLabelKey(status: string): string {
  if (status === 'done') return 'settings.mcp.job.done'
  if (status === 'failed') return 'settings.mcp.job.failed'
  if (status === 'cancelled') return 'settings.mcp.job.cancelled'
  return 'settings.mcp.job.running'
}

function formatJobMeta(
  job: McpRecentJob,
  t: (key: string, vars?: Record<string, unknown>) => string,
): string {
  const parts: string[] = []
  if (job.presetId) parts.push(job.presetId)
  parts.push(t(jobStatusLabelKey(job.status)))
  if (typeof job.seconds === 'number' && Number.isFinite(job.seconds) && job.seconds > 0) {
    parts.push(`${job.seconds.toFixed(1)}s`)
  }
  if (job.outputCount > 0) {
    parts.push(formatText(t('settings.mcp.job.outputs'), { count: job.outputCount }))
  }
  return parts.join(' · ')
}

async function writeToClipboard(
  text: string,
  copyText?: ((text: string) => Promise<boolean> | boolean) | null,
): Promise<boolean> {
  if (!text) return false
  if (typeof copyText === 'function') {
    return Boolean(await Promise.resolve(copyText(text)))
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  return false
}

export function SettingsMcpView({
  t,
  status,
  data = null,
  errorMessage = '',
  refreshing = false,
  busyClientId = '',
  actionError = '',
  copyText = null,
  showToast = null,
  onRetry,
  onRefresh,
  onConfigure,
}: SettingsMcpViewProps) {
  const [copiedKey, setCopiedKey] = React.useState('')
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  async function handleCopy(key: string, text: string, toastKey: string) {
    const ok = await writeToClipboard(text, copyText)
    if (!ok) return
    setCopiedKey(key)
    showToast?.(t(toastKey))
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopiedKey(''), 1800)
  }

  if (status === 'error') {
    return (
      <div className="ofs-settings-error-state">
        <p className="ofs-settings-error" role="alert">
          {t('settings.mcp.loadFailed')}
          {errorMessage ? ` · ${errorMessage}` : ''}
        </p>
        {onRetry ? (
          <button type="button" className="ofs-chip" onClick={onRetry}>
            {t('studio.settings.retry')}
          </button>
        ) : null}
      </div>
    )
  }

  if (status !== 'ready' || !data) {
    return (
      <div
        className="ofs-settings-pane ofs-mcp-settings ofs-mcp-skeleton"
        aria-busy="true"
        aria-label={t('settings.mcp.loading')}
      >
        <div className="ofs-mcp-skeleton-bar" />
        <div className="ofs-mcp-skeleton-line" />
        <div className="ofs-mcp-skeleton-rows">
          <div className="ofs-mcp-skeleton-row" />
          <div className="ofs-mcp-skeleton-row" />
          <div className="ofs-mcp-skeleton-row" />
        </div>
        <div className="ofs-mcp-skeleton-block" />
      </div>
    )
  }

  const { environment, clients, activity, snippetText } = data
  const envHealthy = Boolean(
    environment.node?.ok && environment.serverScriptExists && environment.runtimeReady,
  )
  const connected = Boolean(activity?.connectedRecently)
  const lastTime = formatActivityTime(activity?.lastSeenAt)

  const summaryText = connected
    ? formatText(t('settings.mcp.status.connected'), {
        tool: activity.lastTool || 'MCP',
        time: lastTime || '—',
      })
    : envHealthy
      ? t('settings.mcp.status.ready')
      : !environment.node?.ok
        ? t('settings.mcp.status.nodeMissing')
        : t('settings.mcp.status.incomplete')

  return (
    <div className="ofs-settings-pane ofs-mcp-settings">
      <div className={`ofs-settings-status ${envHealthy ? 'is-ready' : 'is-warn'}`} role="status">
        <span
          className={`ofs-dot ${connected ? 'is-ok is-live' : envHealthy ? 'is-ok' : 'is-warn'}`}
          aria-hidden="true"
        />
        <span className="ofs-settings-status-text" title={summaryText}>
          {summaryText}
        </span>
        <span className="ofs-grow" />
        <button
          type="button"
          className="ofs-settings-text-btn ofs-mcp-refresh-btn"
          disabled={refreshing}
          aria-busy={refreshing || undefined}
          onClick={() => onRefresh?.()}
        >
          <Icon
            name="reroll"
            size={12}
            className={`ofs-mcp-refresh-icon${refreshing ? ' is-spinning' : ''}`}
          />
          <span>{refreshing ? t('settings.mcp.refreshing') : t('settings.mcp.refresh')}</span>
        </button>
      </div>

      <p className="ofs-settings-hint ofs-settings-purpose">{t('settings.mcp.intro')}</p>

      {actionError ? (
        <p className="ofs-settings-error" role="alert">
          {actionError}
        </p>
      ) : null}

      <section className="ofs-settings-section" aria-label={t('settings.mcp.clients.title')}>
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.mcp.clients.title')}</span>
          <span className="ofs-settings-muted">{t('settings.mcp.clients.hint')}</span>
        </div>

        <div className="ofs-mcp-client-list" role="list">
          {clients.map((client) => {
            const busy = busyClientId === client.id
            const configured = client.status === 'configured'
            const outdated = client.status === 'outdated'
            const invalid = client.status === 'invalid_json'
            const showDetected = client.status === 'not_configured' && client.appDetected
            const pathCopied = copiedKey === `path:${client.id}`

            return (
              <div
                key={client.id}
                role="listitem"
                className={`ofs-mcp-client-row is-state-${client.status}`}
              >
                <div className="ofs-mcp-client-info">
                  <div className="ofs-mcp-client-head">
                    <span className="ofs-mcp-client-name">{client.label}</span>
                    {showDetected ? (
                      <span className="ofs-mcp-badge is-detected">
                        {t('settings.mcp.client.detected')}
                      </span>
                    ) : (
                      <span className={`ofs-mcp-badge is-${client.status}`}>
                        {t(clientStatusBadgeKey(client.status))}
                      </span>
                    )}
                  </div>
                  <div className="ofs-mcp-client-path-row">
                    <span className="ofs-mcp-client-path" title={client.configPath}>
                      {client.configPath}
                    </span>
                    {client.configPath ? (
                      <button
                        type="button"
                        className="ofs-mcp-path-copy"
                        data-copied={pathCopied ? 'true' : undefined}
                        aria-label={`${t('settings.mcp.client.copyPath')} · ${client.label}`}
                        title={t('settings.mcp.client.copyPath')}
                        onClick={() =>
                          void handleCopy(
                            `path:${client.id}`,
                            client.configPath,
                            'settings.mcp.client.pathCopied',
                          )
                        }
                      >
                        <Icon name={pathCopied ? 'check' : 'copy'} size={11} />
                      </button>
                    ) : null}
                  </div>
                  {client.error ? (
                    <span className="ofs-settings-error ofs-mcp-client-err">{client.error}</span>
                  ) : null}
                </div>

                <div className="ofs-mcp-client-actions">
                  {configured ? (
                    <>
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={Boolean(busyClientId)}
                        aria-busy={busy || undefined}
                        onClick={() => onConfigure?.(client.id, 'install')}
                      >
                        {busy ? t('settings.mcp.working') : t('settings.mcp.client.reinstall')}
                      </button>
                      <button
                        type="button"
                        className="ofs-settings-text-btn"
                        disabled={Boolean(busyClientId)}
                        onClick={() => onConfigure?.(client.id, 'remove')}
                      >
                        {t('settings.mcp.client.remove')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`ofs-chip${outdated ? ' is-warn-action' : ''}`}
                      disabled={Boolean(busyClientId) || invalid}
                      aria-busy={busy || undefined}
                      onClick={() => onConfigure?.(client.id, 'install')}
                    >
                      {busy
                        ? t('settings.mcp.working')
                        : outdated
                          ? t('settings.mcp.client.update')
                          : t('settings.mcp.client.install')}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </section>

      <section className="ofs-settings-section" aria-label={t('settings.mcp.env.title')}>
        <details
          key={envHealthy ? 'healthy' : 'warn'}
          className="ofs-settings-details ofs-mcp-env-details"
          open={!envHealthy}
        >
          <summary className="ofs-settings-label">
            <span>{t('settings.mcp.env.title')}</span>
          </summary>

          <div className="ofs-settings-subpanel ofs-mcp-env-grid">
          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">
              <span
                className={`ofs-dot ${environment.node?.ok ? 'is-ok' : 'is-warn'}`}
                aria-hidden="true"
              />
              <span>{t('settings.mcp.env.node')}</span>
            </span>
            <span className={`ofs-mcp-env-val${environment.node?.ok ? ' is-ok' : ' is-warn'}`}>
              {environment.node?.available
                ? `v${environment.node.version}${environment.node.ok ? '' : ` (${t('settings.mcp.env.nodeTooOld')})`}`
                : t('settings.mcp.env.nodeMissing')}
            </span>
          </div>

          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">
              <span
                className={`ofs-dot ${environment.serverScriptExists ? 'is-ok' : 'is-warn'}`}
                aria-hidden="true"
              />
              <span>{t('settings.mcp.env.script')}</span>
            </span>
            <span className="ofs-mcp-env-val-wrap">
              <span
                className={`ofs-mcp-env-val${environment.serverScriptExists ? '' : ' is-warn'}`}
                title={environment.serverScript}
              >
                {environment.serverScriptExists
                  ? environment.serverScript
                  : t('settings.mcp.env.scriptMissing')}
              </span>
              {environment.serverScript ? (
                <button
                  type="button"
                  className="ofs-mcp-path-copy"
                  data-copied={copiedKey === 'script' ? 'true' : undefined}
                  aria-label={`${t('settings.mcp.client.copyPath')} · ${t('settings.mcp.env.script')}`}
                  title={t('settings.mcp.client.copyPath')}
                  onClick={() =>
                    void handleCopy(
                      'script',
                      environment.serverScript,
                      'settings.mcp.client.pathCopied',
                    )
                  }
                >
                  <Icon name={copiedKey === 'script' ? 'check' : 'copy'} size={11} />
                </button>
              ) : null}
            </span>
          </div>

          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">
              <span
                className={`ofs-dot ${environment.runtimeReady ? 'is-ok' : 'is-warn'}`}
                aria-hidden="true"
              />
              <span>{t('settings.mcp.env.runtime')}</span>
            </span>
            <span
              className={`ofs-mcp-env-val${environment.runtimeReady ? ' is-ok' : ' is-warn'}`}
              title={environment.runtimeFile}
            >
              {environment.runtimeReady
                ? t('settings.mcp.env.runtimeReady')
                : t('settings.mcp.env.runtimeMissing')}
            </span>
          </div>
        </div>
        </details>
      </section>

      <section className="ofs-settings-section" aria-label={t('settings.mcp.manual.title')}>
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.mcp.manual.title')}</span>
          <button
            type="button"
            className="ofs-chip ofs-mcp-copy-btn"
            data-copied={copiedKey === 'snippet' ? 'true' : undefined}
            onClick={() => void handleCopy('snippet', snippetText, 'settings.mcp.snippet.copied')}
          >
            <Icon name={copiedKey === 'snippet' ? 'check' : 'copy'} size={12} />
            <span>
              {copiedKey === 'snippet'
                ? t('settings.mcp.snippet.copied')
                : t('settings.mcp.snippet.copy')}
            </span>
          </button>
        </div>
        <pre className="ofs-mcp-snippet">
          <code>{snippetText}</code>
        </pre>
      </section>

      <section className="ofs-settings-section" aria-label={t('settings.mcp.activity.title')}>
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.mcp.activity.title')}</span>
          {activity.requestCount > 0 ? (
            <span className="ofs-settings-muted ofs-mcp-activity-count">
              {formatText(t('settings.mcp.activity.count'), { count: activity.requestCount })}
            </span>
          ) : null}
        </div>

        {activity.activities.length === 0 && activity.recentJobs.length === 0 ? (
          <p className="ofs-mcp-empty">{t('settings.mcp.activity.empty')}</p>
        ) : (
          <div className="ofs-mcp-activity-list">
            {activity.recentJobs.map((job) => (
              <div key={job.id} className="ofs-mcp-activity-row">
                <span
                  className={`ofs-dot ${
                    job.status === 'done'
                      ? 'is-ok'
                      : job.status === 'failed'
                        ? 'is-error'
                        : job.status === 'cancelled'
                          ? 'is-idle'
                          : 'is-pending is-live'
                  }`}
                  aria-hidden="true"
                />
                <div className="ofs-mcp-activity-main">
                  <div className="ofs-mcp-activity-line">
                    <span className="ofs-mcp-activity-tool">{job.tool}</span>
                    <span className="ofs-mcp-activity-meta">{formatJobMeta(job, t)}</span>
                    <span className="ofs-grow" />
                    <span className="ofs-mcp-activity-time">
                      {formatActivityTime(job.createdAt)}
                    </span>
                  </div>
                  {job.status === 'failed' && job.error?.message ? (
                    <span className="ofs-mcp-activity-error">{job.error.message}</span>
                  ) : null}
                </div>
              </div>
            ))}
            {activity.activities.slice(0, 6).map((item) => (
              <div key={item.id} className="ofs-mcp-activity-row">
                <span className="ofs-dot is-ok" aria-hidden="true" />
                <div className="ofs-mcp-activity-main">
                  <div className="ofs-mcp-activity-line">
                    <span className="ofs-mcp-activity-tool">{item.tool}</span>
                    <span className="ofs-mcp-activity-meta">
                      {item.method} {item.path}
                    </span>
                    <span className="ofs-grow" />
                    <span className="ofs-mcp-activity-time">
                      {formatActivityTime(item.timestamp)}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

export function SettingsMcpSection({
  t,
  copyText = null,
  showToast = null,
}: SettingsMcpSectionProps) {
  const statusQuery = useMcpStatusQuery()
  const refreshMutation = useRefreshMcpStatusMutation()
  const configureMutation = useConfigureMcpClientMutation()
  const [actionError, setActionError] = React.useState('')

  const status: 'loading' | 'error' | 'ready' = statusQuery.isPending
    ? 'loading'
    : statusQuery.isError || !statusQuery.data
      ? 'error'
      : 'ready'

  async function handleRefresh() {
    setActionError('')
    try {
      await refreshMutation.mutateAsync()
    } catch (cause) {
      const failure = normalizeError(cause)
      setActionError(failure.message || t('settings.mcp.refreshFailed'))
    }
  }

  async function handleConfigure(clientId: string, action: 'install' | 'remove') {
    setActionError('')
    try {
      await configureMutation.mutateAsync({ clientId, action })
      showToast?.(
        t(
          action === 'remove'
            ? 'settings.mcp.client.removedToast'
            : 'settings.mcp.client.savedToast',
        ),
      )
    } catch (cause) {
      const failure = normalizeError(cause)
      setActionError(failure.message || t('settings.mcp.client.actionFailed'))
    }
  }

  return (
    <SettingsMcpView
      t={t}
      status={status}
      data={statusQuery.data ?? null}
      errorMessage={statusQuery.error?.message || ''}
      refreshing={refreshMutation.isPending}
      busyClientId={configureMutation.isPending ? configureMutation.variables?.clientId || '' : ''}
      actionError={actionError}
      copyText={copyText}
      showToast={showToast}
      onRetry={() => void statusQuery.refetch()}
      onRefresh={() => void handleRefresh()}
      onConfigure={(clientId, action) => void handleConfigure(clientId, action)}
    />
  )
}
