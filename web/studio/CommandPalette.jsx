/**
 * 全局命令面板（Cmd/Ctrl + K）：键盘优先切换视图、模式、动作与模型预设。
 */

import React from 'react'

import { SETTINGS } from '../../shared/contract.js'
import { providerLabelOf } from '../logic/status.js'
import { useFocusTrap } from './hooks/useFocusTrap.js'

function textOr(t, key, fallback) {
  if (typeof t !== 'function') return fallback
  const value = t(key)
  return !value || value === key ? fallback : value
}

export function CommandPalette(props) {
  const { open, onClose, t, ui, form, compute, library, actions, onNewDraft } = props
  const dialogRef = React.useRef(null)
  const inputRef = React.useRef(null)
  const [query, setQuery] = React.useState('')
  const [activeIndex, setActiveIndex] = React.useState(0)

  useFocusTrap({ active: open, panelRef: dialogRef, initialFocusRef: inputRef, onClose })

  React.useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  const commands = React.useMemo(() => {
    const list = []
    if (ui?.setView) {
      list.push({
        id: 'view-toggle',
        group: '视图',
        label: ui.view === 'gallery' ? '返回创作台' : '打开画廊',
        shortcut: 'G',
        keywords: 'gallery studio view 画廊 创作台',
        run: () => ui.setView(ui.view === 'gallery' ? 'studio' : 'gallery'),
      })
    }
    if (ui?.setPanelMode) {
      list.push(
        {
          id: 'mode-form',
          group: '模式',
          label: '切换到参数面板',
          keywords: 'form rail panel 表单 参数',
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('form')
          },
        },
        {
          id: 'mode-chat',
          group: '模式',
          label: '切换到创作助手',
          keywords: 'chat assistant agent 对话 助手',
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('chat')
          },
        },
        {
          id: 'mode-mesh3d',
          group: '模式',
          label: '切换到 3D 生成',
          keywords: '3d mesh glb 模型',
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('mesh3d')
          },
        },
      )
    }
    if (typeof onNewDraft === 'function') {
      list.push({
        id: 'action-new-draft',
        group: '动作',
        label: '新建草稿',
        shortcut: 'N',
        keywords: 'new draft creation 新建 草稿',
        run: () => onNewDraft(),
      })
    }
    if (typeof actions?.reroll === 'function') {
      list.push({
        id: 'action-reroll',
        group: '动作',
        label: '重抽当前作品',
        shortcut: 'R',
        keywords: 'reroll variant 重抽 变体',
        run: () => actions.reroll(),
      })
    }
    if (typeof ui?.setCompareOpen === 'function') {
      list.push({
        id: 'action-compare',
        group: '动作',
        label: ui.compareOpen ? '关闭对比原图' : '开启对比原图',
        keywords: 'compare slider diff 对比 原图',
        run: () => ui.setCompareOpen(!ui.compareOpen),
      })
    }
    if (typeof ui?.openSettings === 'function') {
      list.push({
        id: 'action-settings',
        group: '工具',
        label: '打开运行设置',
        keywords: 'settings preferences compute 设置 算力',
        run: () => ui.openSettings(),
      })
    }
    if (typeof ui?.openLogs === 'function') {
      list.push({
        id: 'action-logs',
        group: '工具',
        label: '打开运行日志',
        keywords: 'logs debug console 日志 诊断',
        run: () => ui.openLogs(),
      })
    }

    const switchProviderFn =
      typeof compute?.switchProvider === 'function'
        ? compute.switchProvider
        : typeof compute?.selectProvider === 'function'
          ? compute.selectProvider
          : null
    const providerIds = Array.isArray(compute?.providers) && compute.providers.length > 0
      ? compute.providers
      : SETTINGS.providers
    if (switchProviderFn) {
      for (const item of providerIds) {
        const id = typeof item === 'string' ? item : item?.id
        if (!id) continue
        const label =
          (typeof item === 'object' && item?.label) ||
          providerLabelOf(t, id) ||
          id
        list.push({
          id: `provider-${id}`,
          group: '算力',
          label: `切换算力 · ${label}`,
          keywords: `provider compute gpu ${id} ${label} 算力`,
          run: () => switchProviderFn(id),
        })
      }
    }

    const presets = Array.isArray(compute?.presets)
      ? compute.presets
      : Array.isArray(form?.presets)
        ? form.presets
        : []
    if (typeof form?.selectPreset === 'function') {
      for (const preset of presets.slice(0, 24)) {
        if (!preset?.id) continue
        const label = preset.label || preset.name || preset.id
        list.push({
          id: `preset-${preset.id}`,
          group: '模型',
          label: `切换模型 · ${label}`,
          keywords: `model preset ${preset.id} ${label} ${preset.family || ''}`,
          run: () => {
            ui?.setView?.('studio')
            form.selectPreset(preset.id)
          },
        })
      }
    }

    const recentGallery = Array.isArray(library?.gallery) ? library.gallery : []
    const openWork =
      typeof actions?.previewWork === 'function'
        ? actions.previewWork
        : typeof library?.selectImage === 'function'
          ? library.selectImage
          : null
    if (openWork && recentGallery.length > 0) {
      for (const entry of recentGallery.slice(0, 12)) {
        const path = entry?.image?.path
        if (!path) continue
        const prompt = typeof entry?.item?.prompt === 'string' ? entry.item.prompt.trim() : ''
        const title = prompt ? prompt.slice(0, 48) : entry.image.file || path
        list.push({
          id: `work-${path}`,
          group: '作品',
          label: title,
          keywords: `work recent history ${prompt} ${path} 作品 历史`,
          run: () => {
            ui?.setView?.('studio')
            openWork(entry)
          },
        })
      }
    }
    return list
  }, [ui, form, compute, library, actions, onNewDraft, t])

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter((item) => {
      const hay = `${item.label} ${item.group} ${item.keywords || ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [commands, query])

  if (!open) return null

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : -1

  function runCommand(item) {
    if (!item || typeof item.run !== 'function') return
    onClose?.()
    item.run()
  }

  function handleKeyDown(event) {
    // Esc 由 useFocusTrap 统一处理：它挂在 document 上，是唯一入口，避免双触发。
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (filtered.length > 0) setActiveIndex((prev) => (prev + 1) % filtered.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (filtered.length > 0) setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
      return
    }
    if (event.key === 'Enter' && safeIndex >= 0) {
      event.preventDefault()
      runCommand(filtered[safeIndex])
    }
  }

  return (
    <div
      className="ofs-cmd-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      <div
        ref={dialogRef}
        className="ofs-cmd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={textOr(t, 'studio.command.title', '命令面板')}
        onKeyDown={handleKeyDown}
      >
        <div className="ofs-cmd-search">
          <input
            ref={inputRef}
            type="text"
            className="ofs-cmd-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            placeholder={textOr(t, 'studio.command.placeholder', '搜索命令、模型、算力或视图…')}
            aria-label={textOr(t, 'studio.command.placeholder', '搜索命令、模型、算力或视图…')}
          />
          <kbd className="ofs-cmd-kbd">Esc</kbd>
        </div>
        <div className="ofs-cmd-list" role="listbox">
          {filtered.length === 0 ? (
            <p className="ofs-cmd-empty">{textOr(t, 'studio.command.empty', '没有匹配的命令')}</p>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === safeIndex}
                className={`ofs-cmd-item${idx === safeIndex ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => runCommand(item)}
              >
                <span className="ofs-cmd-group">{item.group}</span>
                <span className="ofs-cmd-label">{item.label}</span>
                {item.shortcut ? <kbd className="ofs-cmd-kbd">{item.shortcut}</kbd> : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
