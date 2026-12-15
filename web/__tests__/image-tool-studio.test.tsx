import type { ReactNode } from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { Studio } from '../studio/Studio.tsx'

const composition = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../studio/useStudio.ts', () => ({ useStudio: () => composition.value }))
vi.mock('../studio/HostStateContext.tsx', () => ({
  HostStateProvider: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../studio/hooks/useStudioUi.js', () => ({ useCompletionNotice: () => {} }))
vi.mock('../studio/hooks/useStudioLogs.js', () => ({ useStudioLogs: () => ({}) }))
vi.mock('../studio/TopBar.jsx', () => ({ TopBar: () => null }))
vi.mock('../studio/Stage.jsx', () => ({ Stage: () => null }))
vi.mock('../studio/Filmstrip.jsx', () => ({ Filmstrip: () => null }))
vi.mock('../studio/Toast.jsx', () => ({ Toast: () => null }))
vi.mock('../studio/CompletedWorksNotice.jsx', () => ({ CompletedWorksNotice: () => null }))
vi.mock('../studio/ChatPanel.jsx', () => ({ ChatPanel: () => <div>chat controls</div> }))
vi.mock('../studio/Rail.jsx', () => ({ Rail: () => <div>creation controls</div> }))
vi.mock('../studio/CommandPalette.jsx', () => ({ CommandPalette: () => null }))
vi.mock('../studio/ReferenceFlyOverlay.jsx', () => ({ ReferenceFlyOverlay: () => null }))
vi.mock('../studio/JobFlyOverlay.jsx', () => ({ JobFlyOverlay: () => null }))
vi.mock('../studio/VastPreflightModal.jsx', () => ({ VastPreflightModal: () => null }))
vi.mock('../studio/SaladPreflightModal.jsx', () => ({ SaladPreflightModal: () => null }))

describe('Studio inpaint panel routing', () => {
  it.each(['chat', 'mesh3d'])(
    'prioritizes Inpaint over %s and restores the previous panel on safe leave',
    (panelMode) => {
      const closeTool = vi.fn()
      const imageTool = {
        editorOpen: true,
        activeTool: { id: 'inpaint' },
        target: { path: 'image.png', prompt: 'portrait' },
        mask: { coverage: 0.2 },
        toolPresets: [{ id: 'sdxl', label: 'SDXL', steps: 25, cfg: 5 }],
        presetId: 'sdxl',
        prompt: '',
        strength: 0.8,
        strengthMax: 1,
        count: 1,
        closeTool,
      }
      composition.value = {
        t: fallbackTranslate('en'),
        isEn: true,
        ui: { view: 'studio', panelMode, setView: vi.fn(), setPanelMode: vi.fn() },
        form: { creationMode: 'image', form: {} },
        compute: { presets: [] },
        library: {},
        guidance: {},
        actions: {},
        imageTool,
      }
      const { rerender } = renderWithQuery(<Studio />)
      expect(screen.getByRole('textbox', { name: 'Redraw content' })).toBeInTheDocument()
      expect(screen.queryByText('chat controls')).not.toBeInTheDocument()
      expect(screen.queryByText('creation controls')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Back to creation' }))
      expect(closeTool).toHaveBeenCalledOnce()
      imageTool.editorOpen = false
      rerender(<Studio />)
      expect(
        screen.getByText(panelMode === 'chat' ? 'chat controls' : 'creation controls'),
      ).toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: 'Redraw content' })).not.toBeInTheDocument()
    },
  )
})
