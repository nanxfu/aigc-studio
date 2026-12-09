import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../studio/editor/PromptEditor.jsx', () => ({
  PromptEditor: ({
    value = '',
    onChange,
    placeholder,
  }: {
    value?: string
    onChange?: (v: string) => void
    placeholder?: string
  }) => (
    <textarea
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}))

import { fallbackTranslate } from '../i18n.js'
import { ChatComposer } from '../studio/chat/ChatComposer.jsx'
import { Mesh3DForm } from '../studio/rail/Mesh3DForm.jsx'
import { ReferenceSection } from '../studio/rail/ReferenceSection.jsx'
import { Mesh3DStage } from '../studio/stage/Mesh3DStage.jsx'
import { WorkPickerModal } from '../studio/WorkPickerModal.tsx'

const t = fallbackTranslate('zh')

const SAMPLE_WORKS = [
  {
    image: {
      path: 'outputs/2026/a.png',
      url: '/api/file?path=outputs%2F2026%2Fa.png',
      name: 'a.png',
      width: 1024,
      height: 1024,
    },
    item: { prompt: 'cyberpunk neon alley at night' },
  },
  {
    image: {
      path: 'outputs/2026/b.png',
      url: '/api/file?path=outputs%2F2026%2Fb.png',
      name: 'b.png',
      width: 1280,
      height: 720,
    },
    item: { prompt: 'minimal ceramic teapot on linen' },
  },
  {
    image: {
      path: 'outputs/2026/c.png',
      url: '/api/file?path=outputs%2F2026%2Fc.png',
      name: 'c.png',
      width: 768,
      height: 1024,
    },
    item: { prompt: 'botanical ink sketch of fern' },
  },
  {
    image: {
      path: 'outputs/2026/clip.mp4',
      url: '/api/file?path=outputs%2F2026%2Fclip.mp4',
      name: 'clip.mp4',
      mediaType: 'video',
      width: 1280,
      height: 720,
      duration: 5.4,
    },
    item: { prompt: 'video clip should be filtered out' },
  },
  {
    image: {
      path: 'outputs/2026/reel.mp4',
      url: '/api/file?path=outputs%2F2026%2Freel.mp4',
      name: 'reel.mp4',
      mediaType: 'video',
      width: 720,
      height: 1280,
      duration: 8,
    },
    item: { prompt: 'second video reel' },
  },
  {
    image: {
      path: 'outputs/2026/merged.mp4',
      url: '/api/file?path=outputs%2F2026%2Fmerged.mp4',
      name: 'merged.mp4',
      mediaType: 'video',
      width: 1280,
      height: 720,
      duration: 13,
    },
    item: { prompt: 'concat summary should be excludable', tool: 'concat' },
  },
  {
    image: {
      path: 'outputs/2026/model.glb',
      url: '/api/file?path=outputs%2F2026%2Fmodel.glb',
      name: 'model.glb',
      mediaType: 'mesh3d',
    },
    item: { prompt: '3d mesh should be filtered out' },
  },
]

describe('WorkPickerModal', () => {
  it('portals to .ofs-root, filters out non-images, and supports search & favorite/collection filters', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onClose = vi.fn()

    const { container } = render(
      <div className="ofs-root">
        <div className="ofs-panel">
          <WorkPickerModal
            t={t}
            open
            onClose={onClose}
            works={SAMPLE_WORKS}
            favorites={['outputs/2026/b.png']}
            collections={[{ id: 'col-1', name: '草图集', paths: ['outputs/2026/c.png'] }]}
            mode="multiple"
            maxSelect={3}
            onSelect={onSelect}
          />
        </div>
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    expect(container.querySelector('.ofs-panel')?.contains(dialog)).toBe(false)
    expect(container.querySelector('.ofs-root')?.contains(dialog)).toBe(true)

    // 视频与 3D 资产被自动过滤，只剩 3 张图像作品
    expect(within(dialog).getByTitle('cyberpunk neon alley at night')).toBeTruthy()
    expect(within(dialog).getByTitle('minimal ceramic teapot on linen')).toBeTruthy()
    expect(within(dialog).getByTitle('botanical ink sketch of fern')).toBeTruthy()
    expect(within(dialog).queryByTitle('video clip should be filtered out')).toBeNull()
    expect(within(dialog).queryByTitle('3d mesh should be filtered out')).toBeNull()

    // 切换收藏筛选
    await user.click(within(dialog).getByRole('tab', { name: /收藏/ }))
    expect(within(dialog).getByTitle('minimal ceramic teapot on linen')).toBeTruthy()
    expect(within(dialog).queryByTitle('cyberpunk neon alley at night')).toBeNull()

    // 切换合集筛选
    await user.click(within(dialog).getByRole('tab', { name: /草图集/ }))
    expect(within(dialog).getByTitle('botanical ink sketch of fern')).toBeTruthy()
    expect(within(dialog).queryByTitle('minimal ceramic teapot on linen')).toBeNull()

    // 搜索过滤 + 清空筛选恢复
    await user.click(within(dialog).getByRole('tab', { name: /全部/ }))
    const searchInput = within(dialog).getByRole('textbox')
    await user.type(searchInput, 'no-such-prompt')
    expect(within(dialog).getByText('没有匹配的作品')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: '清空筛选' }))
    expect(within(dialog).getByTitle('cyberpunk neon alley at night')).toBeTruthy()
  })

  it('supports multi-select confirmation, max cap, and already-added disabled state', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onClose = vi.fn()

    render(
      <div className="ofs-root">
        <WorkPickerModal
          t={t}
          open
          onClose={onClose}
          works={SAMPLE_WORKS}
          mode="multiple"
          maxSelect={2}
          selectedPaths={['outputs/2026/a.png']}
          onSelect={onSelect}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    const existingBtn = within(dialog).getByTitle('cyberpunk neon alley at night')
    expect(existingBtn).toBeDisabled()

    const bBtn = within(dialog).getByTitle('minimal ceramic teapot on linen')
    const cBtn = within(dialog).getByTitle('botanical ink sketch of fern')

    await user.click(bBtn)
    await user.click(cBtn)

    const confirmBtn = within(dialog).getByRole('button', { name: '加入所选（2）' })
    expect(confirmBtn).not.toBeDisabled()
    await user.click(confirmBtn)

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0][0].map((e: { image: { path: string } }) => e.image.path)).toEqual(
      ['outputs/2026/b.png', 'outputs/2026/c.png'],
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('selects immediately and closes in single-select mode', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onClose = vi.fn()

    render(
      <div className="ofs-root">
        <WorkPickerModal
          t={t}
          open
          onClose={onClose}
          works={SAMPLE_WORKS}
          mode="single"
          maxSelect={1}
          onSelect={onSelect}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByTitle('minimal ceramic teapot on linen'))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0][0][0].image.path).toBe('outputs/2026/b.png')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('mediaFilter="video" lists only video clips and renders <video> thumbnails with duration', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()

    const { container } = render(
      <div className="ofs-root">
        <WorkPickerModal
          t={t}
          open
          onClose={vi.fn()}
          works={SAMPLE_WORKS}
          mode="multiple"
          maxSelect={12}
          mediaFilter="video"
          onSelect={onSelect}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    // 图像与 3D 资产被过滤掉，只保留三段视频（含 concat 汇总产物）。
    expect(within(dialog).queryByTitle('cyberpunk neon alley at night')).toBeNull()
    expect(within(dialog).queryByTitle('3d mesh should be filtered out')).toBeNull()
    expect(within(dialog).getByTitle('video clip should be filtered out')).toBeTruthy()
    expect(within(dialog).getByTitle('second video reel')).toBeTruthy()
    expect(within(dialog).getByTitle('concat summary should be excludable')).toBeTruthy()

    const clipCard = within(dialog).getByTitle('video clip should be filtered out')
    const thumb = clipCard.querySelector('video')
    expect(thumb).not.toBeNull()
    expect(thumb?.getAttribute('src')).toBe('/api/file?path=outputs%2F2026%2Fclip.mp4#t=0.1')
    expect((thumb as HTMLVideoElement | null)?.muted).toBe(true)
    expect(thumb?.getAttribute('preload')).toBe('metadata')
    // 时长 / 分辨率角标
    expect(clipCard.querySelector('.ofs-work-picker-clip')?.textContent).toContain('5.4s')
    expect(clipCard.querySelector('.ofs-work-picker-dims')?.textContent).toContain('1280×720')

    await user.click(clipCard)
    await user.click(within(dialog).getByTitle('second video reel'))
    await user.click(within(dialog).getByRole('button', { name: '加入所选（2）' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0][0].map((e: { image: { path: string } }) => e.image.path)).toEqual([
      'outputs/2026/clip.mp4',
      'outputs/2026/reel.mp4',
    ])
    expect(container.querySelector('.ofs-work-picker-video')).not.toBeNull()
  })

  it('excludeConcat drops FFmpeg concat summaries and keeps existing paths disabled', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()

    render(
      <div className="ofs-root">
        <WorkPickerModal
          t={t}
          open
          onClose={vi.fn()}
          works={SAMPLE_WORKS}
          mode="multiple"
          maxSelect={12}
          mediaFilter="video"
          excludeConcat
          selectedPaths={['outputs/2026/clip.mp4']}
          onSelect={onSelect}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByTitle('concat summary should be excludable')).toBeNull()
    expect(within(dialog).getByTitle('video clip should be filtered out')).toBeDisabled()

    await user.click(within(dialog).getByTitle('second video reel'))
    await user.click(within(dialog).getByRole('button', { name: '加入所选（1）' }))
    expect(onSelect.mock.calls[0][0].map((e: { image: { path: string } }) => e.image.path)).toEqual([
      'outputs/2026/reel.mp4',
    ])
  })

  it('video filter shows a video-specific empty state', () => {
    render(
      <div className="ofs-root">
        <WorkPickerModal
          t={t}
          open
          onClose={vi.fn()}
          works={SAMPLE_WORKS.filter((entry) => entry.image.mediaType !== 'video')}
          mode="multiple"
          mediaFilter="video"
          onSelect={vi.fn()}
        />
      </div>,
    )

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('还没有可拼接的视频')).toBeTruthy()
  })
})

describe('Creation page work picker modal triggers', () => {
  it('opens WorkPickerModal from ReferenceSection without inline drawer', async () => {
    const user = userEvent.setup()
    const addReference = vi.fn()

    const { container } = render(
      <div className="ofs-root">
        <ReferenceSection
          t={t}
          references={[]}
          referenceSupported
          referenceMax={4}
          works={SAMPLE_WORKS}
          actions={{ addReference }}
        />
      </div>,
    )

    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    expect(container.querySelector('.ofs-ref-works')).toBeNull()

    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByTitle('cyberpunk neon alley at night'))
    await user.click(within(dialog).getByRole('button', { name: '加入所选（1）' }))

    expect(addReference).toHaveBeenCalledTimes(1)
    expect(addReference.mock.calls[0][0].image.path).toBe('outputs/2026/a.png')
  })

  it('opens WorkPickerModal from ChatComposer without inline drawer', async () => {
    const user = userEvent.setup()
    const addReference = vi.fn()

    const { container } = render(
      <div className="ofs-root">
        <ChatComposer
          t={t}
          ui={{}}
          draft=""
          setDraft={vi.fn()}
          locked={false}
          sending={false}
          interpreting={false}
          streamingAgent={false}
          hasMessages={false}
          onSend={vi.fn()}
          onNewChat={vi.fn()}
          references={[]}
          referenceMax={4}
          referenceSupported
          works={SAMPLE_WORKS}
          actions={{ addReference }}
        />
      </div>,
    )

    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    expect(container.querySelector('.ofs-chat-refs-works')).toBeNull()

    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByTitle('botanical ink sketch of fern'))
    await user.click(within(dialog).getByRole('button', { name: '加入所选（1）' }))

    expect(addReference).toHaveBeenCalledTimes(1)
    expect(addReference.mock.calls[0][0].image.path).toBe('outputs/2026/c.png')
  })

  it('opens WorkPickerModal in single-select mode from Mesh3DForm and Mesh3DStage', async () => {
    const user = userEvent.setup()
    const setMesh3dSource = vi.fn()
    const form = {
      form: {
        references: [],
        mesh3dModel: 'trellis2',
        mesh3dResolution: 512,
        mesh3dAutoCutout: true,
      },
      patchForm: vi.fn(),
    }
    const library = { gallery: SAMPLE_WORKS, favorites: [], collections: [] }

    const { unmount } = render(
      <div className="ofs-root">
        <Mesh3DForm
          t={t}
          ui={{}}
          form={form}
          actions={{ setMesh3dSource }}
          library={library}
          compute={{}}
        />
      </div>,
    )

    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    const formDialog = screen.getByRole('dialog')
    await user.click(within(formDialog).getByTitle('cyberpunk neon alley at night'))
    expect(setMesh3dSource).toHaveBeenCalledTimes(1)
    expect(setMesh3dSource.mock.calls[0][0].image.path).toBe('outputs/2026/a.png')

    unmount()
    setMesh3dSource.mockClear()

    render(
      <div className="ofs-root">
        <Mesh3DStage
          t={t}
          ui={{}}
          form={form}
          actions={{ setMesh3dSource }}
          library={library}
          compute={{}}
        />
      </div>,
    )

    await user.click(screen.getByRole('button', { name: '从作品选择' }))
    const stageDialog = screen.getByRole('dialog')
    await user.click(within(stageDialog).getByTitle('minimal ceramic teapot on linen'))
    expect(setMesh3dSource).toHaveBeenCalledTimes(1)
    expect(setMesh3dSource.mock.calls[0][0].image.path).toBe('outputs/2026/b.png')
  })
})
