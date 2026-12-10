import { screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { renderWithQuery } from '../../test/render-with-query.tsx'
import { fallbackTranslate } from '../i18n.js'
import { Workshop } from '../studio/workshop/Workshop.jsx'

const t = fallbackTranslate('en')

function workshopProps(overrides: Record<string, unknown> = {}) {
  return {
    t,
    ui: { showToast: vi.fn(), setView: vi.fn() },
    compute: {
      workspace: { current: 'work' },
      presets: [],
      hardware: null,
      focusedJob: null,
      activeJob: null,
    },
    library: { gallery: [], lineage: null },
    actions: {},
    initialEntry: null,
    initialTool: 'depth-fx',
    launchRequest: {},
    ...overrides,
  }
}

describe('Workshop launch request', () => {
  it('renders on first open and applies depth execution from a later launch request', () => {
    const view = renderWithQuery(<Workshop {...workshopProps()} />)
    expect(view.container.querySelector('.ofs-workshop')).not.toBeNull()

    const depthTier = screen.getByRole('group', {
      name: t('studio.workshop.depth.execution'),
    })
    expect(
      within(depthTier).getByRole('button', {
        name: t('studio.workshop.depth.execution.edge'),
      }),
    ).toHaveAttribute('aria-pressed', 'true')

    view.rerender(
      <Workshop
        {...workshopProps({
          launchRequest: { initialDepthExecution: 'cloud' },
          initialDepthExecution: 'cloud',
        })}
      />,
    )

    const qualityTier = screen.getByRole('group', {
      name: t('studio.workshop.depth.execution'),
    })
    expect(
      within(qualityTier).getByRole('button', {
        name: t('studio.workshop.depth.execution.quality'),
      }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', {
        name: t('studio.workshop.pbr.execution.cloud'),
      }),
    ).toHaveAttribute('aria-pressed', 'true')
  })
})
