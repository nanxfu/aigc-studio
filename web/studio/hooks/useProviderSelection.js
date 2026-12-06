/** 来源保存串行化，所有执行入口等待同一份保存结果。 */
import React from 'react'
import { SETTINGS, VAST } from '../../../shared/contract.js'
import { saveSettings } from '../../api/resources.js'

export function useProviderSelection({ host, ui, alive }) {
  const pendingRef = React.useRef(null)
  const committedRef = React.useRef(host.state?.provider || SETTINGS.defaultProvider)
  const latestRef = React.useRef({ host, ui, alive })
  latestRef.current = { host, ui, alive }
  const sequenceRef = React.useRef(0)
  const [saving, setSaving] = React.useState(false)
  if (!pendingRef.current && host.state?.provider) committedRef.current = host.state.provider

  function switchProvider(target) {
    if (!SETTINGS.providers.includes(target)) return Promise.resolve(false)
    const previous = pendingRef.current
    if (previous?.target === target) return previous.promise
    if (!previous && target === committedRef.current) return Promise.resolve(true)
    const sequence = ++sequenceRef.current
    const latest = latestRef.current
    latest.host.mutate(prev => prev ? { ...prev, provider: target } : prev)
    setSaving(true)
    const promise = (async () => {
      if (previous) await previous.promise
      const result = await latest.alive(saveSettings({ provider: target }))
      if (!result) return false
      if (!result.ok) {
        if (sequence === sequenceRef.current) {
          latestRef.current.host.mutate(prev => prev ? { ...prev, provider: committedRef.current } : prev)
          latestRef.current.ui.fail(result.code, result.message)
        }
        return false
      }
      committedRef.current = target
      if (sequence === sequenceRef.current) await latestRef.current.host.refresh()
      return sequence === sequenceRef.current
    })().finally(() => {
      if (pendingRef.current?.sequence === sequence) {
        pendingRef.current = null
        setSaving(false)
      }
    })
    pendingRef.current = { target, promise, sequence }
    return promise
  }

  async function waitForProvider(expected) {
    // 等待期间再次选源时跟随最新一次保存；任何保存失败立即停止本次动作。
    while (pendingRef.current) {
      if (!await pendingRef.current.promise) return null
    }
    const provider = committedRef.current
    if (expected && expected !== provider) return null
    return provider
  }

  async function setVastSessionMode(target) {
    if (!VAST.sessionModeIds.includes(target)) return false
    const latest = latestRef.current
    const prevMode = latest.host.state?.vast?.sessionMode || VAST.defaultSessionMode
    if (target === prevMode) return true
    latest.host.mutate((prev) =>
      prev && prev.vast ? { ...prev, vast: { ...prev.vast, sessionMode: target } } : prev,
    )
    setSaving(true)
    try {
      const result = await latest.alive(saveSettings({ vast: { sessionMode: target } }))
      if (!result) return false
      if (!result.ok) {
        latestRef.current.host.mutate((prev) =>
          prev && prev.vast ? { ...prev, vast: { ...prev.vast, sessionMode: prevMode } } : prev,
        )
        latestRef.current.ui.fail(result.code, result.message)
        return false
      }
      await latestRef.current.host.refresh()
      return true
    } finally {
      setSaving(false)
    }
  }

  return { switchProvider, waitForProvider, setVastSessionMode, saving }
}
