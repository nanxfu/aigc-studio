import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildExperimentalPatch,
  experimentalFormOf,
  normalizeAppSettingsView,
} from '../logic/appSettings.js'
import { SettingsExperimentalSection } from '../studio/settings/SettingsExperimentalSection.tsx'

const DICT: Record<string, string> = {
  'settings.experimental.intro': '以下能力仍在迭代验证中',
  'settings.experimental.on': '已开启',
  'settings.experimental.off': '已关闭',
  'settings.experimental.sketchControl.label': '线稿 / 草图参考',
  'settings.experimental.sketchControl.hint': '开启后展示线稿参考卡片',
  'settings.experimental.spatial3dgs.label': '单图 3D 高斯空间视差（3DGS）',
  'settings.experimental.spatial3dgs.hint': '开启后展示实验性的 3DGS 入口',
  'settings.experimental.saveFailed': '实验特性设置保存失败',
  'studio.settings.autoSave': '改动自动保存',
  'studio.settings.saving': '保存中…',
  'studio.settings.savedStatus': '已保存',
}

function t(key: string) {
  return DICT[key] || key
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Experimental settings', () => {
  it('appSettings 归一化与补丁拼装默认关闭实验开关', () => {
    const fallback = normalizeAppSettingsView({})
    expect(fallback.experimental).toEqual({ sketchControl: false, spatial3dgs: false })
    expect(experimentalFormOf(fallback)).toEqual({ sketchControl: false, spatial3dgs: false })

    const enabled = normalizeAppSettingsView({ experimental: { sketchControl: true, spatial3dgs: true } })
    expect(enabled.experimental).toEqual({ sketchControl: true, spatial3dgs: true })
    expect(buildExperimentalPatch({ sketchControl: true, spatial3dgs: false })).toEqual({
      experimental: { sketchControl: true, spatial3dgs: false },
    })
  })

  it('SettingsExperimentalSection 渲染开关并在点击时触发 onChange', () => {
    const onChange = vi.fn()
    render(
      <SettingsExperimentalSection
        t={t}
        status="ready"
        form={{ sketchControl: false, spatial3dgs: false }}
        saving={false}
        onChange={onChange}
      />,
    )

    const toggle = screen.getByRole('switch', { name: '线稿 / 草图参考' }) as HTMLInputElement
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith({ sketchControl: true })

    const gsToggle = screen.getByRole('switch', { name: '单图 3D 高斯空间视差（3DGS）' }) as HTMLInputElement
    expect(gsToggle.checked).toBe(false)
    fireEvent.click(gsToggle)
    expect(onChange).toHaveBeenCalledWith({ spatial3dgs: true })
  })
})
