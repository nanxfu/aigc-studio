/**
 * Vite 入口：挂载工作台，并在挂载前完成运行时语言 / 主题初始化。
 */

import { QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import { createRoot } from 'react-dom/client'

// 层叠顺序固定：先设计变量与基础原语，再各区域样式，最后响应式断点。
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/pipeline.css'
import './styles/model-picker.css'
import './styles/guidance.css'
import './styles/drawers.css'
import './styles/panel.css'
import './styles/pose-picker.css'
import './styles/lora-picker.css'
import './styles/stage.css'
import './styles/filmstrip.css'
import './styles/gallery.css'
import './styles/chat.css'
import './styles/import.css'
import './styles/workshop.css'
import './styles/onboarding.css'
import './styles/stats.css'
import './styles/command-palette.css'
import './styles/responsive.css'

import { detectPreferredLang } from '../shared/locale.js'
import { request, routePath } from './api.ts'
import { fallbackTranslate, getLanguage, normalizeLanguage, setLanguage } from './i18n.js'
import { studioQueryClient } from './query/client.ts'
import { bootstrap, desktop } from './runtime.ts'
import { type ThemePreference, useUiStore } from './stores/useUiStore.ts'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { Studio } from './studio/Studio.tsx'

export const THEME_STORAGE_KEY = 'aigc-studio:theme'
export const LANGUAGE_STORAGE_KEY = 'aigc-studio:lang'

const THEMES: readonly ThemePreference[] = ['light', 'dark', 'system']

export function normalizeTheme(theme: unknown): ThemePreference {
  const value = typeof theme === 'string' ? theme.trim().toLowerCase() : ''
  return (THEMES as readonly string[]).includes(value) ? (value as ThemePreference) : 'system'
}

function readStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // 隐私模式 / 存储不可写不阻断设置生效
  }
}

export function applyTheme(theme: unknown): ThemePreference {
  const next = normalizeTheme(theme)
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-theme', next)
  }
  writeStorage(THEME_STORAGE_KEY, next)
  useUiStore.getState().setTheme(next)
  return next
}

function detectBrowserLanguage(): string {
  if (typeof navigator === 'undefined') return 'zh'
  const raw =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages[0]
      : navigator.language
  return detectPreferredLang({ locale: typeof raw === 'string' ? raw : '', fallback: 'zh' })
}

export function applyLanguage(lang: unknown): string {
  const next = setLanguage(lang)
  writeStorage(LANGUAGE_STORAGE_KEY, next)
  useUiStore.getState().setLang(next)
  try {
    const bridge = desktop() as { setLocale?: (locale: string) => void }
    bridge.setLocale?.(next)
  } catch {
    // 非桌面环境或旧 preload 忽略
  }
  return next
}

interface InitialAppSettings {
  ui?: { lang?: string; theme?: string }
  onboarding?: { status?: string }
  [key: string]: unknown
}

async function loadAppSettings(): Promise<InitialAppSettings | null> {
  try {
    const result = await request<{ settings?: InitialAppSettings }>(routePath('appSettings'), {
      method: 'GET',
    })
    if (!result || result.ok !== true || !result.data || typeof result.data !== 'object')
      return null
    const view = result.data.settings
    return view && typeof view === 'object' && !Array.isArray(view) ? view : null
  } catch {
    return null
  }
}

function App({ initialSettings }: { initialSettings: InitialAppSettings | null }) {
  const [lang, setLang] = React.useState<string>(getLanguage())
  const t = React.useMemo(() => fallbackTranslate(lang), [lang])

  const onAppearanceChange = React.useCallback((next?: { lang?: string; theme?: string }) => {
    if (!next || typeof next !== 'object') return
    if (next.lang) setLang(applyLanguage(next.lang))
    if (next.theme) applyTheme(next.theme)
  }, [])

  return (
    <ErrorBoundary>
      <QueryClientProvider client={studioQueryClient}>
        <Studio
          t={t}
          onAppearanceChange={onAppearanceChange}
          defaultOnboardingOpen={initialSettings?.onboarding?.status === 'pending'}
        />
      </QueryClientProvider>
    </ErrorBoundary>
  )
}

async function boot(): Promise<void> {
  const runtime = bootstrap() as Record<string, any>
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.platform = desktop().platform || 'browser'
  }
  const bootUi = runtime && runtime.ui && typeof runtime.ui === 'object' ? runtime.ui : {}
  applyLanguage(
    bootUi.lang || runtime.lang || readStorage(LANGUAGE_STORAGE_KEY) || detectBrowserLanguage(),
  )
  applyTheme(bootUi.theme || runtime.theme || readStorage(THEME_STORAGE_KEY) || 'system')

  const settings = await loadAppSettings()
  const ui = settings && settings.ui && typeof settings.ui === 'object' ? settings.ui : {}
  applyLanguage(normalizeLanguage(ui.lang) || bootUi.lang || getLanguage())
  applyTheme(ui.theme || bootUi.theme || normalizeTheme(readStorage(THEME_STORAGE_KEY)))

  const rootEl = document.getElementById('root')
  if (!rootEl) throw new Error('缺少 #root 容器，无法挂载工作台')
  createRoot(rootEl).render(<App initialSettings={settings} />)
}

void boot()

if (import.meta.env.DEV) {
  void import('./devtools/hover-inspector.js').then(({ installHoverInspector }) =>
    installHoverInspector(),
  )
}
