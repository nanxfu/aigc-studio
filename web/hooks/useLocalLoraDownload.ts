import { useEffect, useState } from 'react'
import type { LocalLoraDownloadItem } from '../../shared/types/events.ts'
import { cancelLocalLoraDownload, fetchLocalLoraDownloads } from '../api/localModels.ts'

interface LoraDownloadSample {
  bytes: number
  at: number
}

interface LoraDownloadStoreState {
  downloads: LocalLoraDownloadItem[]
  rates: Record<string, number>
  cancellingIds: Record<string, boolean>
}

const listeners = new Set<(state: LoraDownloadStoreState) => void>()
const samples = new Map<string, LoraDownloadSample>()
let initialized = false

let storeState: LoraDownloadStoreState = {
  downloads: [],
  rates: {},
  cancellingIds: {},
}

function notify() {
  for (const listener of [...listeners]) listener(storeState)
}

function updateRates(items: LocalLoraDownloadItem[]): Record<string, number> {
  const nextRates: Record<string, number> = {}
  const activeIds = new Set<string>()
  const now = Date.now()

  for (const item of items) {
    activeIds.add(item.id)
    if (item.phase !== 'downloading') {
      samples.delete(item.id)
      continue
    }
    const bytes = Math.max(0, Number(item.downloadedBytes) || 0)
    const prev = samples.get(item.id)
    if (!prev || bytes < prev.bytes) {
      samples.set(item.id, { bytes, at: now })
      continue
    }
    const dt = (now - prev.at) / 1000
    if (dt >= 0.4) {
      const rate = Math.max(0, (bytes - prev.bytes) / dt)
      nextRates[item.id] = rate
      samples.set(item.id, { bytes, at: now })
    } else {
      const prevRate = storeState.rates[item.id]
      if (prevRate !== undefined) nextRates[item.id] = prevRate
    }
  }

  for (const id of [...samples.keys()]) {
    if (!activeIds.has(id)) samples.delete(id)
  }
  return nextRates
}

export function applyLocalLoraDownloadSnapshot(payload: { downloads?: LocalLoraDownloadItem[] } | null | undefined) {
  const items = Array.isArray(payload?.downloads) ? payload.downloads : []
  const nextCancelling: Record<string, boolean> = {}
  for (const item of items) {
    if (storeState.cancellingIds[item.id] || item.phase === 'cancelling') {
      nextCancelling[item.id] = true
    }
  }
  storeState = {
    downloads: items,
    rates: updateRates(items),
    cancellingIds: nextCancelling,
  }
  notify()
}

export function useLocalLoraDownload() {
  const [state, setState] = useState<LoraDownloadStoreState>(storeState)

  useEffect(() => {
    listeners.add(setState)
    setState(storeState)
    if (!initialized) {
      initialized = true
      void fetchLocalLoraDownloads().then((res) => {
        if (res.ok) applyLocalLoraDownloadSnapshot({ downloads: res.downloads })
      }).catch(() => {})
    }
    return () => {
      listeners.delete(setState)
    }
  }, [])

  async function cancel(id: string) {
    if (!id) return
    storeState = {
      ...storeState,
      cancellingIds: { ...storeState.cancellingIds, [id]: true },
    }
    notify()
    try {
      const res = await cancelLocalLoraDownload(id)
      if (res.ok) applyLocalLoraDownloadSnapshot({ downloads: res.downloads })
    } catch {}
  }

  return {
    downloads: state.downloads,
    rates: state.rates,
    cancellingIds: state.cancellingIds,
    cancel,
  }
}
