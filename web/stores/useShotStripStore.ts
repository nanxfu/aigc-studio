import { create } from 'zustand'

import {
  addShotToStrip,
  draftShotOf,
  removeShotFromStrip,
  reorderShots,
  shotOfEntry,
} from '../logic/shotStrip.js'

export interface ShotStripEntry {
  image?: {
    path?: string
    url?: string
    mediaType?: string
    width?: number
    height?: number
    duration?: number
    prompt?: string
  }
  item?: { tool?: string; prompt?: string; sourceImage?: string } | null
}

export interface ShotItem {
  path: string
  url: string
  width: number
  height: number
  duration: number | null
  prompt: string
  sourceImage: string
  createdAt: string
  entry: ShotStripEntry
}

export interface ShotStripDraft {
  number: number
  url: string
  framePath: string
  status: 'draft' | 'generating'
  /** 关联的新画布任务 id：生成中点击卡片据此回到等待态，任务结束时据此回退草稿态。 */
  jobId?: string
  /** 任务失败 / 取消后钉住卡片：切去看别的作品也不静默销毁，等用户自己决定重试或收起。 */
  pinned?: boolean
}

export interface ShotDraftCard {
  index: number
  url: string
  status: 'draft' | 'generating'
}

export interface ShotStripState {
  open: boolean
  shots: ShotItem[]
  draft: ShotStripDraft | null
  sequentialPlaying: boolean

  openWithShot: (entry: unknown) => void
  addShots: (entries: unknown[]) => void
  replaceWithShot: (entry: unknown) => void
  moveShot: (from: number, to: number) => void
  removeShot: (path: string) => void
  setDraft: (draft: ShotStripDraft | null) => void
  dismissDraft: () => void
  setSequentialPlaying: (playing: boolean) => void
  closeAndClear: () => void
}

function finiteNumber(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function asEntry(value: unknown): ShotStripEntry {
  return value && typeof value === 'object' ? (value as ShotStripEntry) : {}
}

function normalizeShot(value: unknown): ShotItem | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const path = typeof record.path === 'string' ? record.path : ''
  const url = typeof record.url === 'string' ? record.url : ''
  if (!path || !url) return null
  const duration = Number(record.duration)
  return {
    path,
    url,
    width: finiteNumber(record.width),
    height: finiteNumber(record.height),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    prompt: typeof record.prompt === 'string' ? record.prompt : '',
    sourceImage: typeof record.sourceImage === 'string' ? record.sourceImage : '',
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    entry: asEntry(record.entry),
  }
}

function normalizeList(value: unknown): ShotItem[] {
  if (!Array.isArray(value)) return []
  const list: ShotItem[] = []
  for (const item of value) {
    const shot = normalizeShot(item)
    if (shot) list.push(shot)
  }
  return list
}

/** 作品条目 → 分镜；非视频或缺少路径时返回 null。 */
export function shotItemOfEntry(entry: unknown): ShotItem | null {
  return normalizeShot(shotOfEntry(entry))
}

export function normalizeShotDraft(value: unknown): ShotStripDraft | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const number = Math.round(Number(record.number))
  const url = typeof record.url === 'string' ? record.url : ''
  const framePath = typeof record.framePath === 'string' ? record.framePath : ''
  if (!Number.isFinite(number) || number < 2 || !url) return null
  return {
    number,
    url,
    framePath,
    status: record.status === 'generating' ? 'generating' : 'draft',
    ...(typeof record.jobId === 'string' && record.jobId ? { jobId: record.jobId } : {}),
    ...(record.pinned === true ? { pinned: true } : {}),
  }
}

/**
 * 草稿虚拟卡：段号 / 缩略图 / 状态齐备时产出可渲染的卡；否则按「没有草稿」处理。
 *
 * `web/logic/shotStrip.js` 仍是纯 JS，TS 对其解构参数的推断不完整，这里用显式入参
 * 收口，调用方不必在组件里做类型断言。
 */
export function shotDraftCardOf(draft: ShotStripDraft | null | undefined): ShotDraftCard | null {
  if (!draft) return null
  // 纯 JS 的推断只看到 `{ url, status }`；显式收窄入参形状后调用，避免调用方断言。
  const build = draftShotOf as unknown as (input: {
    index: number
    url: string
    status: string
  }) => ShotDraftCard | null
  return build({ index: draft.number, url: draft.url, status: draft.status })
}

export const useShotStripStore = create<ShotStripState>((set, get) => ({
  open: false,
  shots: [],
  draft: null,
  sequentialPlaying: false,

  openWithShot: (entry) => {
    const shot = shotItemOfEntry(entry)
    set((state) => {
      if (state.shots.length > 0) return { open: true }
      if (!shot) return { open: true }
      return { open: true, shots: [shot] }
    })
  },

  addShots: (entries) => {
    const list = Array.isArray(entries) ? entries : []
    const current = get().shots
    let next = current
    for (const entry of list) {
      const shot = shotItemOfEntry(entry)
      if (!shot) continue
      next = normalizeList(addShotToStrip(next, shot))
    }
    if (current === next || next.length === current.length) return 0
    set({ shots: next, open: true })
    return next.length - current.length
  },

  replaceWithShot: (entry) => {
    const shot = shotItemOfEntry(entry)
    if (!shot) return
    set({ open: true, shots: [shot], draft: null, sequentialPlaying: false })
  },

  moveShot: (from, to) => {
    const next = normalizeList(reorderShots(get().shots, from, to))
    set({ shots: next })
  },

  removeShot: (path) => {
    const target = typeof path === 'string' ? path : ''
    if (!target) return
    set((state) => {
      const next = normalizeList(removeShotFromStrip(state.shots, target))
      if (next.length === state.shots.length) return state
      const collapsed = next.length === 0 && !state.draft
      return {
        shots: next,
        open: collapsed ? false : state.open,
        sequentialPlaying: next.length < 2 ? false : state.sequentialPlaying,
      }
    })
  },

  setDraft: (draft) => set({ draft: normalizeShotDraft(draft) }),
  dismissDraft: () => set({ draft: null }),
  setSequentialPlaying: (sequentialPlaying) => set({ sequentialPlaying: Boolean(sequentialPlaying) }),
  closeAndClear: () =>
    set({ open: false, shots: [], draft: null, sequentialPlaying: false }),
}))
