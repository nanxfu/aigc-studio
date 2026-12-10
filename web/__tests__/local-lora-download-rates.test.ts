import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LocalLoraDownloadItem } from '../../shared/types/events.ts'
import { loraDownloadStateOf } from '../hooks/useLocalLoraDownload.ts'

const MB = 1024 * 1024

function item(
  id: string,
  downloadedBytes: number,
  phase: LocalLoraDownloadItem['phase'] = 'downloading',
): LocalLoraDownloadItem {
  return {
    id,
    name: id,
    source: 'civitai',
    phase,
    downloadedBytes,
    totalBytes: 100 * MB,
    cancellable: true,
    message: '',
    updatedAt: 0,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('local LoRA download rates', () => {
  it('smooths a single burst with a 3s window and EMA', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let state = loraDownloadStateOf({ downloads: [item('lora-smooth', 0)] })
    expect(state.rates['lora-smooth']).toBeUndefined()

    vi.setSystemTime(1000)
    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 1 * MB)] }, state)
    expect(state.rates['lora-smooth']).toBe(1 * MB)

    vi.setSystemTime(2000)
    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 2 * MB)] }, state)
    expect(state.rates['lora-smooth']).toBe(1 * MB)

    vi.setSystemTime(2400)
    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 12 * MB)] }, state)
    const burst = state.rates['lora-smooth']
    // 单拍瞬时 26MB/s，窗口 + EMA 后应落在稳定值附近而不是直接显示尖峰。
    expect(burst).toBeGreaterThan(1 * MB)
    expect(burst).toBeLessThan(15 * MB)

    vi.setSystemTime(10000)
    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 12 * MB)] }, state)
    expect(state.rates['lora-smooth']).toBeLessThan(burst)

    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 12 * MB, 'verifying')] }, state)
    expect(state.rates['lora-smooth']).toBeUndefined()

    vi.setSystemTime(11000)
    state = loraDownloadStateOf({ downloads: [item('lora-smooth', 13 * MB)] }, state)
    expect(state.rates['lora-smooth']).toBeUndefined()
  })

  it('drops the sample window when bytes move backwards', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let state = loraDownloadStateOf({ downloads: [item('lora-rollback', 0)] })
    vi.setSystemTime(1000)
    state = loraDownloadStateOf({ downloads: [item('lora-rollback', 5 * MB)] }, state)
    expect(state.rates['lora-rollback']).toBe(5 * MB)

    vi.setSystemTime(2000)
    state = loraDownloadStateOf({ downloads: [item('lora-rollback', 2 * MB)] }, state)
    expect(state.rates['lora-rollback']).toBeUndefined()

    vi.setSystemTime(3000)
    state = loraDownloadStateOf({ downloads: [item('lora-rollback', 3 * MB)] }, state)
    expect(state.rates['lora-rollback']).toBe(1 * MB)
  })
})
