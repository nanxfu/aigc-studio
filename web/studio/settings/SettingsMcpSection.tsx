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
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  async function handleCopy() {
    const text = data?.snippetText || ''
    if (!text) return
    let ok = false
    if (typeof copyText === 'function') {
      ok = Boolean(await Promise.resolve(copyText(text)))
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text)
        ok = true
      } catch {
        ok = false
      }
    }
    if (!ok) return
    setCopied(true)
    showToast?.(t('settings.mcp.snippet.copied'))
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800)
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
    return <p className="ofs-settings-note">{t('settings.mcp.loading')}</p>
  }

  const { environment, clients, activity, snippetText } = data
  const envHealthy = Boolean(environment.node?.ok && environment.serverScriptExists && environment.runtimeReady)
  const connected = Boolean(activity?.connectedRecently)

  const summaryText = connected
    ? formatText(t('settings.mcp.status.connected'), {
        tool: activity.lastTool || 'MCP',
        time: formatActivityTime(activity.lastSeenAt),
      })
    : envHealthy
      ? t('settings.mcp.status.ready')
      : !environment.node?.ok
        ? t('settings.mcp.status.nodeMissing')
        : t('settings.mcp.status.incomplete')

  return (
    <div className="ofs-settings-pane ofs-mcp-settings">
      <div className={`ofs-settings-status${envHealthy ? ' is-ready' : ' is-error'}`} role="status">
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
          className="ofs-settings-text-btn"
          disabled={refreshing}
          onClick={() => onRefresh?.()}
        >
          {refreshing ? t('settings.mcp.refreshing') : t('settings.mcp.refresh')}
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
            return (
              <div key={client.id} role="listitem" className="ofs-mcp-client-row">
                <div className="ofs-mcp-client-info">
                  <div className="ofs-mcp-client-head">
                    <span className="ofs-mcp-client-name">{client.label}</span>
                    <span className={`ofs-mcp-badge is-${client.status}`}>
                      {t(clientStatusBadgeKey(client.status))}
                    </span>
                    {client.appDetected ? (
                      <span className="ofs-mcp-badge is-detected">{t('settings.mcp.client.detected')}</span>
                    ) : null}
                  </div>
                  <span className="ofs-mcp-client-path" title={client.configPath}>
                    {client.configPath}
                  </span>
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
                      className="ofs-chip"
                      disabled={Boolean(busyClientId) || invalid}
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

      <section className="ofs-settings-section" aria-label={t('settings.mcp.manual.title')}>
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.mcp.manual.title')}</span>
          <button
            type="button"
            className="ofs-chip ofs-mcp-copy-btn"
            data-copied={copied ? 'true' : undefined}
            onClick={() => void handleCopy()}
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            <span>{copied ? t('settings.mcp.snippet.copied') : t('settings.mcp.snippet.copy')}</span>
          </button>
        </div>
        <pre className="ofs-mcp-snippet">
          <code>{snippetText}</code>
        </pre>

        <div className="ofs-settings-subpanel ofs-mcp-env-grid">
          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">{t('settings.mcp.env.node')}</span>
            <span className={`ofs-mcp-env-val${environment.node?.ok ? ' is-ok' : ' is-warn'}`}>
              {environment.node?.available
                ? `v${environment.node.version}${environment.node.ok ? '' : ` (${t('settings.mcp.env.nodeTooOld')})`}`
                : t('settings.mcp.env.nodeMissing')}
            </span>
          </div>
          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">{t('settings.mcp.env.script')}</span>
            <span className="ofs-mcp-env-val" title={environment.serverScript}>
              {environment.serverScript}
            </span>
          </div>
          <div className="ofs-mcp-env-row">
            <span className="ofs-mcp-env-key">{t('settings.mcp.env.runtime')}</span>
            <span className="ofs-mcp-env-val" title={environment.runtimeFile}>
              {environment.runtimeReady
                ? t('settings.mcp.env.runtimeReady')
                : t('settings.mcp.env.runtimeMissing')}
            </span>
          </div>
        </div>
      </section>

      <section className="ofs-settings-section" aria-label={t('settings.mcp.activity.title')}>
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.mcp.activity.title')}</span>
          {activity.requestCount > 0 ? (
            <span className="ofs-settings-muted">
              {formatText(t('settings.mcp.activity.count'), { count: activity.requestCount })}
            </span>
          ) : null}
        </div>

        {activity.activities.length === 0 && activity.recentJobs.length === 0 ? (
          <p className="ofs-settings-muted">{t('settings.mcp.activity.empty')}</p>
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
                <span className="ofs-mcp-activity-tool">{job.tool}</span>
                <span className="ofs-mcp-activity-meta">
                  {[job.presetId, job.status, job.outputCount > 0 ? `${job.outputCount}` : '']
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span className="ofs-grow" />
                <span className="ofs-mcp-activity-time">{formatActivityTime(job.createdAt)}</span>
              </div>
            ))}
            {activity.activities.slice(0, 6).map((item) => (
              <div key={item.id} className="ofs-mcp-activity-row">
                <span className="ofs-dot is-ok" aria-hidden="true" />
                <span className="ofs-mcp-activity-tool">{item.tool}</span>
                <span className="ofs-mcp-activity-meta">
                  {item.method} {item.path}
                </span>
                <span className="ofs-grow" />
                <span className="ofs-mcp-activity-time">{formatActivityTime(item.timestamp)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

export function SettingsMcpSection({ t, copyText = null, showToast = null }: SettingsMcpSectionProps) {
  const statusQuery = useMcpStatusQuery()
  const refreshMutation = useRefreshMcpStatusMutation()
  const configureMutation = useConfigureMcpClientMutation()
  const [actionError, setActionError] = React.useState('')

  const status: 'loading' | 'error' | 'ready' = statusQuery.isPending
    ? 'loading'
    : statusQuery.isError || !statusQuery.data
      ? 'error'
      : 'ready'

  async function handleConfigure(clientId: string, action: 'install' | 'remove') {
    setActionError('')
    try {
      await configureMutation.mutateAsync({ clientId, action })
      showToast?.(
        t(action === 'remove' ? 'settings.mcp.client.removedToast' : 'settings.mcp.client.savedToast'),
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
      onRefresh={() => void refreshMutation.mutateAsync()}
      onConfigure={(clientId, action) => void handleConfigure(clientId, action)}
    />
  )
}
