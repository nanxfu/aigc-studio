import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runWorkshopPipeline } from '../api/workshop.ts'
import { fallbackTranslate } from '../i18n.js'
import { BatchWorkshopMenu } from '../studio/gallery/BatchWorkshopMenu.jsx'

/**
 * 一个可控的 Host fetch 桩：按 URL 后缀分发 `/api/workshop/*` 与 `/api/job`。
 * 流水线测试要验证「第二步读到第一步产物」，所以这里返回真实形状的响应体，
 * 让 submitWorkshopOp / vectorizeWorkshopImage / fetchJob 全部走真实代码路径。
 */
function installHost() {
  const originalFetch = globalThis.fetch
  const calls: {
    op: Record<string, unknown>[]
    vectorize: Record<string, unknown>[]
    job: string[]
  } = { op: [], vectorize: [], job: [] }
  let jobPolls = 0
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    if (url.includes('/api/workshop/op')) {
      calls.op.push(body)
      return new Response(JSON.stringify({ ok: true, jobId: `job_${calls.op.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/workshop/vectorize')) {
      calls.vectorize.push(body)
      return new Response(
        JSON.stringify({ ok: true, svg: '<svg/>', width: 64, height: 64, bytes: 5 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/job')) {
      jobPolls += 1
      calls.job.push(url)
      // 第一次轮询还在跑，第二次返回 done 并给出产物路径。
      const done = jobPolls > 1
      return new Response(
        JSON.stringify(
          done
            ? {
                id: 'job_1',
                status: 'done',
                output: { images: [{ path: 'outputs/derived/cutout.png' }] },
              }
            : { id: 'job_1', status: 'running' },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

describe('BatchWorkshopMenu', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders nothing when no paths are selected', () => {
    const { container } = render(<BatchWorkshopMenu paths={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('runs selected batch preset, isolates single failure, and shows final summary', async () => {
    const onComplete = vi.fn()
    const runner = vi.fn(async ({ op, paths, onProgress }) => {
      onProgress?.({
        completed: 1,
        succeeded: 1,
        failed: 0,
        total: paths.length,
        cancelled: false,
        currentPath: paths[0],
        results: [{ path: paths[0], ok: true, jobId: 'j_1' }],
      })
      const final = {
        completed: 2,
        succeeded: 1,
        failed: 1,
        total: paths.length,
        cancelled: false,
        currentPath: '',
        results: [
          { path: paths[0], ok: true, jobId: 'j_1' },
          { path: paths[1], ok: false, code: 'failed', message: 'mock error' },
        ],
      }
      onProgress?.(final)
      return final
    })

    render(
      <BatchWorkshopMenu
        paths={['outputs/a/01.png', 'outputs/b/01.png']}
        runner={runner}
        onComplete={onComplete}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /批量送入工坊/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /批量抠图/ }))

    await waitFor(() => {
      expect(runner).toHaveBeenCalledTimes(1)
      expect(runner.mock.calls[0][0].op).toBe('cutout')
      expect(runner.mock.calls[0][0].paths).toEqual(['outputs/a/01.png', 'outputs/b/01.png'])
    })

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith(
        expect.objectContaining({ op: 'cutout', succeeded: 1, failed: 1, total: 2 }),
      )
      expect(screen.getByRole('status').textContent).toContain('已入队 1 项')
      expect(screen.getByRole('status').textContent).toContain('失败 1')
    })
  })

  it('lists pipeline presets with their step chain and hint', () => {
    render(<BatchWorkshopMenu paths={['outputs/a/01.png']} runner={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /批量送入工坊/ }))

    const sprite = screen.getByRole('menuitem', { name: /序列帧就绪/ })
    expect(sprite.textContent).toContain('抹除背景 → SVG 矢量')
    expect(sprite.getAttribute('title')).toBe('抠图去背 → 转 SVG，得到可直接放进游戏工程的矢量道具')

    // pixel-ready 是两步 GPU 链：按钮上要标出它花两个 GPU 任务。
    const pixel = screen.getByRole('menuitem', { name: /像素素材就绪/ })
    expect(pixel.textContent).toContain('抹除背景 → PBR 材质拆解')
    expect(pixel.textContent).toContain('2 GPU')

    // 纯 vectorize 预设零 GPU 任务，按钮上不出现 GPU 标记。
    expect(screen.getByRole('menuitem', { name: /图标矢量化/ }).textContent).toBe(
      '图标矢量化 · SVG 矢量',
    )
  })

  it('uses unified t() translations for English UI and supports ArrowUp/ArrowDown keyboard navigation', () => {
    const tEn = fallbackTranslate('en')
    render(<BatchWorkshopMenu t={tEn} paths={['outputs/a/01.png']} runner={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: 'Batch Workshop' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })

    const items = screen.getAllByRole('menuitem')
    expect(items.length).toBeGreaterThan(4)
    expect(document.activeElement).toBe(items[0])

    const sprite = screen.getByRole('menuitem', { name: /Sprite ready/ })
    expect(sprite.textContent).toContain('Remove background → SVG vectorize')

    const menu = screen.getByRole('menu')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])

    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[0])

    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 1])

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('runs a pipeline preset through pipelineRunner and reports success', async () => {
    const onComplete = vi.fn()
    const pipelineRunner = vi.fn(async ({ presetId, paths, onProgress }) => {
      const final = {
        ok: true,
        presetId,
        completed: 1,
        succeeded: 1,
        failed: 0,
        total: paths.length,
        cancelled: false,
        currentPath: '',
        results: [{ path: paths[0], ok: true, jobId: 'job_1', steps: [] }],
      }
      onProgress?.(final)
      return final
    })

    render(
      <BatchWorkshopMenu
        paths={['outputs/a/01.png']}
        runner={vi.fn()}
        pipelineRunner={pipelineRunner}
        onComplete={onComplete}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /批量送入工坊/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /序列帧就绪/ }))

    await waitFor(() => {
      expect(pipelineRunner).toHaveBeenCalledTimes(1)
      expect(pipelineRunner.mock.calls[0][0].presetId).toBe('sprite-ready')
    })
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith(
        expect.objectContaining({ presetId: 'sprite-ready', succeeded: 1 }),
      )
      // sprite-ready 以 vectorize 收尾：本机直接出 SVG，汇总是「完成」而不是「已入队」。
      expect(screen.getByRole('status').textContent).toContain('完成')
    })
  })

  it('rejects an unknown preset id with a readable message', async () => {
    const outcome = await runWorkshopPipeline({
      presetId: 'no-such-preset',
      paths: ['outputs/a/01.png'],
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.code).toBe('unknown_preset')
    expect(outcome.message).toContain('no-such-preset')
    expect(outcome.results).toEqual([])
  })

  it('rejects an oversized batch instead of truncating it', async () => {
    const paths = Array.from({ length: 32 }, (_, i) => `outputs/a/${i}.png`)
    const outcome = await runWorkshopPipeline({ presetId: 'icon-vector', paths })
    expect(outcome.ok).toBe(false)
    expect(outcome.code).toBe('too_many')
    expect(outcome.total).toBe(32)
    expect(outcome.message).toMatch(/最多 \d+ 张/)
    expect(outcome.results).toEqual([])
  })

  it('chains cutout → vectorize for one path and reports success', async () => {
    const host = installHost()
    try {
      const outcome = await runWorkshopPipeline({
        presetId: 'sprite-ready',
        paths: ['outputs/a/01.png'],
        waitSeconds: 5,
      })
      expect(outcome.ok).toBe(true)
      expect(outcome.succeeded).toBe(1)
      expect(outcome.failed).toBe(0)
      // cutout 走 GPU 提交，vectorize 走本机矢量化，顺序不能反。
      expect(host.calls.op).toHaveLength(1)
      expect(host.calls.op[0]).toEqual({ op: 'remove-bg', path: 'outputs/a/01.png' })
      expect(host.calls.vectorize).toHaveLength(1)
      expect(outcome.results[0].jobId).toBe('job_1')
      expect(outcome.results[0].svg).toBe('<svg/>')
    } finally {
      host.restore()
    }
  })

  it('feeds the upstream job output path into the second GPU step', async () => {
    const host = installHost()
    try {
      const outcome = await runWorkshopPipeline({
        presetId: 'pixel-ready',
        paths: ['outputs/a/01.png'],
        waitSeconds: 5,
      })
      expect(outcome.ok).toBe(true)
      expect(outcome.succeeded).toBe(1)
      // 第一步读原图，第二步必须读第一步任务的产物，而不是又处理一遍原图。
      expect(host.calls.op).toEqual([
        { op: 'remove-bg', path: 'outputs/a/01.png' },
        { op: 'pbr', path: 'outputs/derived/cutout.png' },
      ])
      expect(host.calls.job.length).toBeGreaterThanOrEqual(2)
      // 产物路径记在「产生它」的第一步上，第二步标记为读上游。
      expect(outcome.results[0].steps?.[0].producedPath).toBe('outputs/derived/cutout.png')
      expect(outcome.results[0].steps?.[1].input).toBe('upstream')
    } finally {
      host.restore()
    }
  })

  it('does not block remaining paths when one path fails a step', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      // 第一张图的提交被 Host 拒绝，第二张照常走完整条链。
      if (url.includes('/api/workshop/op') && body.path === 'outputs/a/bad.png') {
        return new Response(
          JSON.stringify({ error: { code: 'invalid_path', message: '源图不存在' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/workshop/op')) {
        return new Response(JSON.stringify({ ok: true, jobId: 'job_ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/job')) {
        return new Response(
          JSON.stringify({
            id: 'job_ok',
            status: 'done',
            output: { images: [{ path: 'outputs/derived/cutout.png' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    try {
      const outcome = await runWorkshopPipeline({
        presetId: 'pixel-ready',
        paths: ['outputs/a/bad.png', 'outputs/a/02.png'],
        waitSeconds: 5,
      })
      expect(outcome.total).toBe(2)
      expect(outcome.failed).toBe(1)
      expect(outcome.succeeded).toBe(1)
      const bad = outcome.results.find((item) => item.path === 'outputs/a/bad.png')
      expect(bad?.ok).toBe(false)
      expect(bad?.code).toBe('invalid_path')
      expect(bad?.message).toBe('源图不存在')
      const good = outcome.results.find((item) => item.path === 'outputs/a/02.png')
      expect(good?.ok).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('stops remaining paths and marks cancelled when aborted mid-run', async () => {
    const controller = new AbortController()
    const seen: { completed: number; cancelled: boolean }[] = []
    const outcome = await runWorkshopPipeline({
      presetId: 'icon-vector',
      paths: ['outputs/a/01.png', 'outputs/a/02.png', 'outputs/a/03.png'],
      signal: controller.signal,
      onProgress: (progress) => {
        seen.push({ completed: progress.completed, cancelled: progress.cancelled })
        // 第一张完成后立刻取消。
        if (progress.completed === 1) controller.abort()
      },
    })
    expect(outcome.cancelled).toBe(true)
    expect(outcome.completed).toBe(1)
    expect(outcome.total).toBe(3)
    // 只跑了一张，剩余两张没有结果。
    expect(outcome.results).toHaveLength(1)
    expect(seen.at(-1)?.cancelled).toBe(true)
  })

  it('offers a ZIP entry that downloads with the returned filename', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    const clicks: { href: string; download: string }[] = []
    const originalCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = originalCreateElement(tag)
      if (tag === 'a') {
        const anchor = el as HTMLAnchorElement
        anchor.click = () => clicks.push({ href: anchor.href, download: anchor.download })
      }
      return el
    }) as typeof document.createElement)
    try {
      const zipExporter = vi.fn(async (paths: string[], name?: string) => ({
        ok: true as const,
        status: 200,
        blob: new Blob(['zip']),
        filename: `${name}-abc.zip`,
      }))
      render(
        <BatchWorkshopMenu
          paths={['outputs/a/01.png', 'outputs/a/02.png']}
          runner={vi.fn()}
          zipExporter={zipExporter}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: /批量送入工坊/ }))
      fireEvent.click(screen.getByRole('menuitem', { name: /打包下载 ZIP/ }))

      await waitFor(() => {
        expect(screen.getByRole('status').textContent).toContain('collection-abc.zip')
      })
      expect(zipExporter).toHaveBeenCalledWith(
        ['outputs/a/01.png', 'outputs/a/02.png'],
        'collection',
      )
      expect(clicks).toEqual([{ href: 'blob:mock', download: 'collection-abc.zip' }])
    } finally {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  })
})
