/**
 * 全局命令面板（Cmd/Ctrl + K）：键盘优先切换视图、模式、动作与模型预设。
 */

import React from 'react'

import { SETTINGS } from '../../shared/contract.js'
import { formatText } from '../logic/format.js'
import { providerLabelOf } from '../logic/status.js'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { usePresence } from './hooks/usePresence.js'

function textOr(t, key, fallback) {
  if (typeof t !== 'function') return fallback
  const value = t(key)
  return !value || value === key ? fallback : value
}

/** 带上可搜索别名的按钮文案：中文标签 + 英文关键词，两种输入都能命中。 */
function cmd(t, key, extra = '') {
  const label = textOr(t, key, key)
  return { label, keywords: `${extra} ${label}`.trim() }
}

export function CommandPalette(props) {
  const { open, onClose, t, ui, form, compute, library, actions, onNewDraft } = props
  const dialogRef = React.useRef(null)
  const inputRef = React.useRef(null)
  const [query, setQuery] = React.useState('')
  const [activeIndex, setActiveIndex] = React.useState(0)

  const presence = usePresence(open, 170)

  useFocusTrap({
    active: open,
    panelRef: dialogRef,
    initialFocusRef: inputRef,
    onClose: presence.exiting ? undefined : onClose,
  })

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
      const toGallery = ui.view !== 'gallery'
      const view = cmd(
        t,
        toGallery ? 'studio.command.view.toGallery' : 'studio.command.view.toStudio',
        'gallery studio view 作品库 创作',
      )
      list.push({
        id: 'view-toggle',
        group: textOr(t, 'studio.command.group.view', 'View'),
        label: view.label,
        shortcut: 'G',
        keywords: view.keywords,
        run: () => ui.setView(toGallery ? 'gallery' : 'studio'),
      })
    }
    if (ui?.setPanelMode) {
      const group = textOr(t, 'studio.command.group.mode', 'Mode')
      list.push(
        {
          id: 'mode-form',
          group,
          label: textOr(t, 'studio.command.mode.form', 'Form panel'),
          keywords: `form rail panel 表单 参数 ${textOr(t, 'studio.command.mode.form', 'Form panel')}`,
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('form')
          },
        },
        {
          id: 'mode-chat',
          group,
          label: textOr(t, 'studio.command.mode.chat', 'Creation assistant'),
          keywords: `chat assistant agent 对话 助手 ${textOr(t, 'studio.command.mode.chat', '')}`,
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('chat')
          },
        },
        {
          id: 'mode-mesh3d',
          group,
          label: textOr(t, 'studio.command.mode.mesh3d', '3D generation'),
          keywords: `3d mesh glb 模型 ${textOr(t, 'studio.command.mode.mesh3d', '')}`,
          run: () => {
            ui.setView?.('studio')
            ui.setPanelMode('mesh3d')
          },
        },
      )
    }
    const actionGroup = textOr(t, 'studio.command.group.action', 'Action')
    if (typeof onNewDraft === 'function') {
      list.push({
        id: 'action-new-draft',
        group: actionGroup,
        ...cmd(t, 'studio.command.action.newDraft', 'new draft creation 新建 草稿'),
        shortcut: 'N',
        run: () => onNewDraft(),
      })
    }
    if (typeof actions?.reroll === 'function') {
      list.push({
        id: 'action-reroll',
        group: actionGroup,
        ...cmd(t, 'studio.command.action.reroll', 'reroll variant 重抽 变体'),
        shortcut: 'R',
        run: () => actions.reroll(),
      })
    }
    if (typeof actions?.openWorkshop === 'function') {
      const selected = library && library.selected ? library.selected : null
      list.push({
        id: 'action-workshop',
        group: actionGroup,
        ...cmd(t, 'studio.command.action.workshop', 'workshop tools cutout tile pbr 工坊 后处理'),
        run: () => actions.openWorkshop(selected),
      })
    }
    if (typeof ui?.setCompareOpen === 'function') {
      list.push({
        id: 'action-compare',
        group: actionGroup,
        ...cmd(
          t,
          ui.compareOpen ? 'studio.command.action.compareOff' : 'studio.command.action.compareOn',
          'compare slider diff 对比 原图',
        ),
        run: () => ui.setCompareOpen(!ui.compareOpen),
      })
    }
    const toolsGroup = textOr(t, 'studio.command.group.tools', 'Tools')
    if (typeof ui?.openSettings === 'function') {
      list.push({
        id: 'action-settings',
        group: toolsGroup,
        ...cmd(t, 'studio.command.action.settings', 'settings preferences compute 设置 算力'),
        run: () => ui.openSettings(),
      })
    }
    if (typeof ui?.openLogs === 'function') {
      list.push({
        id: 'action-logs',
        group: toolsGroup,
        ...cmd(t, 'studio.command.action.logs', 'logs debug console 日志 诊断'),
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
          group: textOr(t, 'studio.command.group.compute', 'Compute'),
          label: formatText(textOr(t, 'studio.command.switchProvider', 'Compute · {name}'), { name: label }),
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
          group: textOr(t, 'studio.command.group.model', 'Model'),
          label: formatText(textOr(t, 'studio.command.switchModel', 'Model · {name}'), { name: label }),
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
          group: textOr(t, 'studio.command.group.work', 'Work'),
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

  if (!presence.mounted) return null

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
      data-exiting={presence.exiting ? 'true' : undefined}
      onMouseDown={(event) => {
        if (!presence.exiting && event.target === event.currentTarget) onClose?.()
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
