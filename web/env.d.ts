/// <reference types="vite/client" />

export interface StudioBootstrap {
  apiBaseUrl: string
  authToken: string
  launchTicket: string
  platform: string
  native: boolean
}

export interface StudioDesktopBridge {
  platform: string
  isElectron: boolean
  bootstrap?: Partial<StudioBootstrap>
  pickDirectory?: (options?: Record<string, unknown>) => Promise<string | null>
  openExternal?: (url: string) => Promise<void>
  updater?: {
    check?: () => Promise<unknown>
    download?: () => Promise<unknown>
    install?: () => Promise<unknown>
    onEvent?: (listener: (event: unknown) => void) => () => void
  }
  [key: string]: unknown
}

declare global {
  interface Window {
    aigcStudio?: StudioDesktopBridge
    __AIGC_STUDIO__?: Partial<StudioBootstrap>
  }

  interface Navigator {
    gpu?: {
      requestAdapter?: (options?: Record<string, unknown>) => Promise<unknown>
      getPreferredCanvasFormat?: () => string
    }
  }
}
