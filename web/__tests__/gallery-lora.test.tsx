import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { GalleryCard } from '../studio/gallery/GalleryCard.jsx'

describe('GalleryCard LoRA metadata', () => {
  it('shows the mounted LoRA and scale from the work metadata', () => {
    const entry = {
      image: {
        path: 'outputs/lora.png',
        url: '/api/file?path=outputs/lora.png',
        file: 'lora.png',
        width: 1024,
        height: 1024,
        seed: 42,
        mediaType: 'image',
      },
      item: {
        prompt: 'pixel character',
        presetId: 'flux2-klein-4b',
        params: { lora: { id: 'custom', name: 'Pixel Hero', scale: 0.85 } },
      },
    }

    const noop = vi.fn()
    render(
      <GalleryCard
        t={(key) => key}
        entry={entry}
        cardKey="outputs/lora.png"
        aspect="1"
        staggerDelay=""
        selecting={false}
        checked={false}
        favorite={false}
        confirming={false}
        onTogglePick={noop}
        onOpenStudio={noop}
        onPreview={noop}
        onRedraw={noop}
        onZoom={noop}
        onToggleFavorite={noop}
        onAskDelete={noop}
        onCancelDelete={noop}
        onDelete={noop}
      />,
    )

    expect(screen.getByText('studio.meta.lora · Pixel Hero ×0.85')).toBeInTheDocument()
  })
})
