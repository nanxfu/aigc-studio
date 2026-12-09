/**
 * 顶层渲染错误边界：防止单个子组件未捕获异常击穿整棵 React 树导致白屏，
 * 并提供一键重置/刷新入口。
 */

import React from 'react'

interface ErrorBoundaryProps {
  children: React.ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ErrorBoundary] Uncaught render error:', error, info.componentStack)
    try {
      const bridge = (window as unknown as { aigcStudio?: { reportRendererError?: (p: unknown) => void } }).aigcStudio
      bridge?.reportRendererError?.({
        kind: 'react-boundary',
        message: error?.message || String(error),
        stack: [error?.stack, info?.componentStack].filter(Boolean).join('\n').slice(0, 2400),
      })
    } catch {
      // ignore
    }
  }

  handleRetry = (): void => {
    this.setState({ error: null })
  }

  handleReload = (): void => {
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload()
    }
  }

  handleExportDiagnostics = (): void => {
    try {
      const bridge = (window as unknown as { aigcStudio?: { exportDiagnostics?: () => Promise<unknown> } }).aigcStudio
      void bridge?.exportDiagnostics?.()
    } catch {
      // ignore
    }
  }

  render(): React.ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          padding: '24px',
          background: 'var(--ofs-bg, #111113)',
          color: 'var(--ofs-ink-1, #f4f4f2)',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          gap: '12px',
          textAlign: 'center',
        }}
      >
        <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 600 }}>界面渲染遇到异常</h2>
        <p style={{ margin: 0, fontSize: '13px', opacity: 0.72, maxWidth: '480px', wordBreak: 'break-word' }}>
          {error.message || String(error)}
        </p>
        <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: '1px solid rgba(255,255,255,0.16)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            尝试恢复
          </button>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: 'none',
              background: 'var(--ofs-accent, #e6613e)',
              color: '#fff',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            刷新页面
          </button>
          {typeof window !== 'undefined' &&
          typeof (window as unknown as { aigcStudio?: { exportDiagnostics?: unknown } }).aigcStudio
            ?.exportDiagnostics === 'function' ? (
            <button
              type="button"
              onClick={this.handleExportDiagnostics}
              style={{
                padding: '6px 14px',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.16)',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: '13px',
              }}
            >
              导出诊断包
            </button>
          ) : null}
        </div>
      </div>
    )
  }
}
