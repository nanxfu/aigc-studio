/**
 * docs-board 终端美化渲染与零依赖交互式 TUI。
 * - 非 TTY 或 --plain：输出带色彩、进度条与时间线导轨的静态速览
 * - TTY 交互模式：支持 Tab 切换视图、上下浏览、/ 实时筛选、Enter 终端内预览文档、o 外部打开、r 实时刷新
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { emitKeypressEvents } from 'node:readline'

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g

export function createAnsi(enabled) {
  const wrap = (open, close = '\x1b[0m') =>
    enabled ? (s) => `${open}${s}${close}` : (s) => String(s)
  return {
    enabled,
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    italic: wrap('\x1b[3m'),
    underline: wrap('\x1b[4m'),
    inverse: wrap('\x1b[7m'),
    red: wrap('\x1b[31m'),
    green: wrap('\x1b[32m'),
    yellow: wrap('\x1b[33m'),
    blue: wrap('\x1b[34m'),
    magenta: wrap('\x1b[35m'),
    cyan: wrap('\x1b[36m'),
    white: wrap('\x1b[37m'),
    gray: wrap('\x1b[90m'),
    brightCyan: wrap('\x1b[96m'),
    brightGreen: wrap('\x1b[92m'),
    brightYellow: wrap('\x1b[93m'),
    bgSel: wrap('\x1b[48;5;238m', '\x1b[0m'),
    bgTab: wrap('\x1b[46m\x1b[30m\x1b[1m', '\x1b[0m'),
    bgBadgeRed: wrap('\x1b[41m\x1b[97m\x1b[1m', '\x1b[0m'),
    bgBadgeYellow: wrap('\x1b[43m\x1b[30m\x1b[1m', '\x1b[0m'),
    bgBadgeGreen: wrap('\x1b[42m\x1b[30m\x1b[1m', '\x1b[0m'),
  }
}

export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_RE, '')
}

function charWidth(codePoint) {
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0x3247 && codePoint !== 0x303f) ||
      (codePoint >= 0x3250 && codePoint <= 0x4dbf) ||
      (codePoint >= 0x4e00 && codePoint <= 0xa4c6) ||
      (codePoint >= 0xa960 && codePoint <= 0xa97c) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6b) ||
      (codePoint >= 0xff01 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f9ff))
  ) {
    return 2
  }
  return 1
}

export function displayWidth(str) {
  let w = 0
  for (const ch of stripAnsi(str)) {
    w += charWidth(ch.codePointAt(0) ?? 0)
  }
  return w
}

export function clipWidth(str, maxWidth) {
  if (maxWidth <= 0) return ''
  const plain = String(str ?? '')
  if (displayWidth(plain) <= maxWidth) return plain
  let out = ''
  let w = 0
  for (const ch of plain) {
    const cw = charWidth(ch.codePointAt(0) ?? 0)
    if (w + cw > maxWidth - 1) break
    out += ch
    w += cw
  }
  return `${out}…`
}

export function padWidth(str, targetWidth) {
  const w = displayWidth(str)
  if (w >= targetWidth) return str
  return `${str}${' '.repeat(targetWidth - w)}`
}

function renderProgressBar(done, pending, ansi, barWidth = 8) {
  const total = done + pending
  if (total === 0) return ansi.gray('—')
  const ratio = done / total
  const filled = Math.round(ratio * barWidth)
  const empty = barWidth - filled
  const pct = Math.round(ratio * 100)
  const color = ratio >= 1 ? ansi.brightGreen : ratio >= 0.5 ? ansi.cyan : ansi.yellow
  return `${color('█'.repeat(filled))}${ansi.gray('░'.repeat(empty))} ${color(`${done}/${total}`)} ${ansi.dim(`(${pct}%)`)}`
}

function colorCategory(cat, ansi) {
  if (cat === '规划') return ansi.cyan('[规划]')
  if (cat === '核心') return ansi.blue('[核心]')
  if (cat === '发版') return ansi.magenta('[发版]')
  return ansi.gray(`[${cat}]`)
}

function colorAction(action, uncommitted, ansi) {
  const mark = uncommitted ? '*' : ''
  if (action === '新增') return ansi.brightGreen(`+${mark} 新增`)
  if (action === '删除') return ansi.red(`-${mark} 删除`)
  if (action === '重命名') return ansi.magenta(`→${mark} 移动`)
  return ansi.yellow(`~${mark} 修改`)
}

function openInEditor(absPath) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', absPath], {
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
      return true
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(opener, [absPath], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  } catch {
    return false
  }
}

export function printPrettySummary(state, { useColor = true, boardRel = 'docs/BOARD.md' } = {}) {
  const ansi = createAnsi(useColor)
  const { nowLabel, opts, workingTree, timeline, planRows, metaCache } = state
  const cols = Math.min(Math.max(process.stdout.columns || 100, 72), 120)
  const rule = ansi.gray('─'.repeat(Math.max(20, cols - 2)))

  const stalePlans = planRows
    .filter((p) => p.staleSeverity >= 2)
    .sort((a, b) => b.staleSeverity - a.staleSeverity || b.idleDays - a.idleDays)
  const readyArchive = planRows.filter((p) => p.staleSeverity === 1)
  const activeCount = planRows.filter((p) => p.staleSeverity === 0).length

  console.log('')
  console.log(ansi.cyan(`╭${'─'.repeat(Math.max(20, cols - 2))}╮`))
  console.log(
    `${ansi.cyan('│')}  ${ansi.bold(ansi.brightCyan('AIGC Studio 开发文档看板'))}  ${ansi.dim(nowLabel)}`,
  )
  console.log(
    `${ansi.cyan('│')}  ${ansi.brightGreen(`● 进行中 ${planRows.length}`)} ${ansi.dim(`(活跃 ${activeCount})`)}  ${ansi.gray('│')}  ${workingTree.length > 0 ? ansi.brightYellow(`✎ 未提交 ${workingTree.length}`) : ansi.dim('✎ 未提交 0')}  ${ansi.gray('│')}  ${stalePlans.length > 0 ? ansi.red(`! 防遗忘 ${stalePlans.length}`) : ansi.dim('! 防遗忘 0')}  ${ansi.gray('│')}  ${readyArchive.length > 0 ? ansi.green(`✓ 可归档 ${readyArchive.length}`) : ansi.dim('✓ 可归档 0')}`,
  )
  console.log(ansi.cyan(`╰${'─'.repeat(Math.max(20, cols - 2))}╯`))

  if (workingTree.length > 0) {
    console.log(
      `\n${ansi.bold(ansi.brightYellow('▸ 工作区未提交变动'))} ${ansi.gray('─'.repeat(30))}`,
    )
    for (const item of workingTree) {
      const meta = metaCache(item.rel)
      const act = colorAction(item.action, true, ansi)
      const cat = colorCategory(item.category, ansi)
      console.log(
        `  ${padWidth(act, 8)} ${cat} ${ansi.bold(item.rel)}  ${ansi.dim('—')} ${clipWidth(meta.title, 44)}`,
      )
    }
  }

  if (stalePlans.length > 0 || readyArchive.length > 0) {
    console.log(
      `\n${ansi.bold(ansi.red(`▸ 防遗忘提醒（>= ${opts.stale} 天未更新）`))} ${ansi.gray('─'.repeat(22))}`,
    )
    for (const p of stalePlans.slice(0, 8)) {
      const daysTag =
        p.staleSeverity === 3
          ? ansi.red(`${String(p.idleDays).padStart(2, ' ')}天前`)
          : ansi.yellow(`${String(p.idleDays).padStart(2, ' ')}天前`)
      const bar = p.totalTasks > 0 ? `  ${renderProgressBar(p.done, p.pending, ansi, 6)}` : ''
      console.log(`  ${daysTag}  ${ansi.bold(p.rel)}${bar}`)
      console.log(`        ${ansi.dim(clipWidth(p.title, 60))}`)
    }
    if (readyArchive.length > 0) {
      console.log(
        `  ${ansi.green(`✓ 另有 ${readyArchive.length} 篇规划待办已 100% 清零，可归档`)} ${ansi.dim(`(${readyArchive.map((p) => p.name).join(', ')})`)}`,
      )
    }
  }

  const label = opts.date ? opts.date : `最近 ${opts.days} 天`
  console.log(
    `\n${ansi.bold(ansi.brightCyan(`▸ 按天变更时间线（${label}）`))} ${ansi.gray('─'.repeat(24))}`,
  )
  if (timeline.length === 0) {
    console.log(`  ${ansi.dim('(该时间范围内没有匹配的文档变更)')}`)
  } else {
    const shownDays = timeline.slice(0, 7)
    for (let dIdx = 0; dIdx < shownDays.length; dIdx++) {
      const day = shownDays[dIdx]
      const added = day.items.filter((i) => i.action === '新增').length
      const modified = day.items.filter((i) => i.action === '修改').length
      const counts = [
        added > 0 ? ansi.brightGreen(`+${added}`) : '',
        modified > 0 ? ansi.yellow(`~${modified}`) : '',
      ]
        .filter(Boolean)
        .join(' ')
      console.log(
        `  ${ansi.brightCyan('●')} ${ansi.bold(`${day.date} ${day.weekday}`)} ${ansi.dim(`(${day.items.length} 篇)`)} ${counts}`,
      )
      const rail = dIdx < shownDays.length - 1 ? ansi.gray('│') : ' '
      for (const item of day.items) {
        const act = colorAction(item.action, item.uncommitted, ansi)
        const cat = colorCategory(item.category, ansi)
        const subj = clipWidth(item.subjects[0] ?? '', 42)
        console.log(
          `  ${rail}  ${padWidth(act, 8)} ${cat} ${ansi.white(item.rel)} ${subj ? ansi.dim(`— ${subj}`) : ''}`,
        )
      }
      if (dIdx < shownDays.length - 1) console.log(`  ${ansi.gray('│')}`)
    }
    if (timeline.length > 7) {
      console.log(`  ${ansi.dim(`… 其余 ${timeline.length - 7} 天详见 ${boardRel}`)}`)
    }
  }

  console.log(`\n${rule}`)
  if (opts.write) {
    console.log(`  ${ansi.green('✓')} 已同步看板文档: ${ansi.underline(boardRel)}`)
  }
  console.log(
    `  ${ansi.dim('提示: 直接在交互终端运行 npm run docs:board 进入可浏览 TUI；加 --plain 仅打印速览')}\n`,
  )
}

function buildTabItems(tab, state, filterText) {
  const q = filterText.trim().toLowerCase()
  const matches = (...parts) =>
    !q ||
    parts.some((p) =>
      String(p ?? '')
        .toLowerCase()
        .includes(q),
    )
  const { workingTree, timeline, planRows, metaCache } = state

  if (tab === 0) {
    /** @type {Array<{ kind: 'header', label: string, meta?: string } | { kind: 'item', rel: string, action: string, category: string, uncommitted?: boolean, title: string, detail: string, date: string }>} */
    const rows = []
    if (workingTree.length > 0) {
      const wtMatched = workingTree.filter((item) => {
        const meta = metaCache(item.rel)
        return matches(item.rel, meta.title, item.action, '未提交')
      })
      if (wtMatched.length > 0) {
        rows.push({
          kind: 'header',
          label: `工作区未提交 (${wtMatched.length} 篇)`,
          meta: 'Working Tree',
        })
        for (const item of wtMatched) {
          const meta = metaCache(item.rel)
          rows.push({
            kind: 'item',
            rel: item.rel,
            action: item.action,
            category: item.category,
            uncommitted: true,
            title: meta.title,
            detail: `未提交 · ${item.mtime || ''}`,
            date: '今天',
          })
        }
      }
    }
    for (const day of timeline) {
      const dayMatched = day.items.filter((item) => {
        const meta = metaCache(item.rel)
        return matches(
          day.date,
          day.weekday,
          item.rel,
          meta.title,
          item.subjects.join(' '),
          item.category,
        )
      })
      if (dayMatched.length === 0) continue
      rows.push({
        kind: 'header',
        label: `${day.date} ${day.weekday}`,
        meta: `${dayMatched.length} 篇`,
      })
      for (const item of dayMatched) {
        const meta = metaCache(item.rel)
        rows.push({
          kind: 'item',
          rel: item.rel,
          action: item.action,
          category: item.category,
          uncommitted: item.uncommitted,
          title: meta.title,
          detail: item.subjects[0] ?? '',
          date: day.date,
        })
      }
    }
    return rows
  }

  if (tab === 1) {
    const stale = planRows
      .filter((p) => p.staleSeverity >= 2)
      .sort((a, b) => b.staleSeverity - a.staleSeverity || b.idleDays - a.idleDays)
      .filter((p) => matches(p.rel, p.title, p.lastSubject, p.health))
    const archive = planRows
      .filter((p) => p.staleSeverity === 1)
      .filter((p) => matches(p.rel, p.title, p.lastSubject, p.health))

    const rows = []
    if (stale.length > 0) {
      rows.push({
        kind: 'header',
        label: `超过 ${state.opts.stale} 天未更新的规划`,
        meta: `${stale.length} 篇`,
      })
      for (const p of stale) rows.push({ kind: 'plan', plan: p })
    }
    if (archive.length > 0) {
      rows.push({ kind: 'header', label: '待办已清 · 可考虑归档', meta: `${archive.length} 篇` })
      for (const p of archive) rows.push({ kind: 'plan', plan: p })
    }
    return rows
  }

  const matchedPlans = planRows.filter((p) =>
    matches(p.rel, p.title, p.lastSubject, p.health, p.hints.join(' ')),
  )
  return matchedPlans.map((p) => ({ kind: 'plan', plan: p }))
}

function formatPreviewLine(line, ansi, maxCols) {
  const clipped = clipWidth(line, maxCols)
  if (/^#\s+/.test(line)) return ansi.bold(ansi.brightCyan(clipped))
  if (/^##\s+/.test(line)) return ansi.bold(ansi.cyan(clipped))
  if (/^###\s+/.test(line)) return ansi.bold(ansi.white(clipped))
  if (/^\s*[-*+]\s+\[[xX]\]\s+/.test(line)) return ansi.green(clipped)
  if (/^\s*[-*+]\s+\[\s\]\s+/.test(line)) return ansi.brightYellow(clipped)
  if (/^\s*>/.test(line)) return ansi.dim(clipped)
  if (/^\s*```/.test(line)) return ansi.gray(clipped)
  return clipped
}

export function runInteractiveTui({ loadState, rootDir, boardRel = 'docs/BOARD.md' }) {
  const ansi = createAnsi(true)
  let state = loadState()
  let tab = 0 // 0=时间线, 1=防遗忘, 2=规划全览
  let cursor = 0
  let scrollTop = 0
  let filterText = ''
  let searchMode = false
  let toast = state.opts.write ? `已同步 ${boardRel}` : ''
  let toastTimer = null

  /** @type {null | { rel: string, title: string, lines: string[], scroll: number, todoOnly: boolean }} */
  let preview = null

  const setToast = (msg) => {
    toast = msg
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toast = ''
      render()
    }, 2600)
  }

  const getSelectableIndices = (rows) => {
    const out = []
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].kind !== 'header') out.push(i)
    }
    return out
  }

  const renderPreview = (cols, rowsHeight) => {
    const out = []
    const srcLines = preview.todoOnly
      ? preview.lines.filter((l) => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(l) || /^#{1,3}\s+/.test(l))
      : preview.lines
    const bodyHeight = Math.max(5, rowsHeight - 4)
    const maxScroll = Math.max(0, srcLines.length - bodyHeight)
    preview.scroll = Math.max(0, Math.min(preview.scroll, maxScroll))

    out.push(
      ` ${ansi.bgTab(' 预览 ')} ${ansi.bold(preview.rel)} ${ansi.dim(`— ${clipWidth(preview.title, Math.max(16, cols - preview.rel.length - 16))}`)}`,
    )
    out.push(ansi.gray('─'.repeat(cols)))

    if (srcLines.length === 0) {
      out.push(
        `  ${ansi.dim(preview.todoOnly ? '该文档没有任务勾选列表（按 t 切回全文）' : '(空文档)')}`,
      )
    } else {
      const slice = srcLines.slice(preview.scroll, preview.scroll + bodyHeight)
      for (const line of slice) {
        out.push(` ${formatPreviewLine(line, ansi, cols - 2)}`)
      }
    }

    while (out.length < rowsHeight - 2) out.push('')
    out.push(ansi.gray('─'.repeat(cols)))
    const pos = `${preview.scroll + 1}-${Math.min(preview.scroll + bodyHeight, srcLines.length)}/${srcLines.length}`
    const modeTag = preview.todoOnly ? ansi.brightYellow('[仅待办/标题]') : ansi.dim('[全文]')
    out.push(
      ` ${modeTag} ${ansi.dim(pos)}  ${ansi.cyan('↑↓/PgUp/PgDn')} 滚动  ${ansi.cyan('t')} 切换仅待办  ${ansi.cyan('o')} 外部打开  ${ansi.cyan('Esc/q')} 返回${toast ? `  ${ansi.green(toast)}` : ''}`,
    )
    return out
  }

  const render = () => {
    const cols = Math.max(process.stdout.columns || 100, 60)
    const rowsHeight = Math.max(process.stdout.rows || 28, 16)

    if (preview) {
      const lines = renderPreview(cols, rowsHeight)
      process.stdout.write(`\x1b[H\x1b[2J${lines.join('\n')}`)
      return
    }

    const { nowLabel, workingTree, planRows } = state
    const staleCount = planRows.filter((p) => p.staleSeverity >= 2).length
    const archiveCount = planRows.filter((p) => p.staleSeverity === 1).length

    const listRows = buildTabItems(tab, state, filterText)
    const selectable = getSelectableIndices(listRows)
    if (selectable.length === 0) {
      cursor = 0
    } else {
      cursor = Math.max(0, Math.min(cursor, selectable.length - 1))
    }
    const activeRowIdx = selectable[cursor] ?? -1

    const out = []
    // Top bar
    out.push(
      ` ${ansi.bold(ansi.brightCyan('AIGC Studio 开发文档看板'))} ${ansi.dim(nowLabel)}   ${ansi.brightGreen(`进行中 ${planRows.length}`)} ${ansi.gray('·')} ${workingTree.length > 0 ? ansi.brightYellow(`未提交 ${workingTree.length}`) : ansi.dim('未提交 0')} ${ansi.gray('·')} ${staleCount > 0 ? ansi.red(`防遗忘 ${staleCount}`) : ansi.dim('防遗忘 0')} ${ansi.gray('·')} ${archiveCount > 0 ? ansi.green(`可归档 ${archiveCount}`) : ansi.dim('可归档 0')}`,
    )

    // Tabs + search indicator
    const tabs = [
      { id: 0, label: '1 时间线' },
      { id: 1, label: `2 防遗忘 (${staleCount + archiveCount})` },
      { id: 2, label: `3 规划全览 (${planRows.length})` },
    ]
    const tabLine = tabs
      .map((t) => (t.id === tab ? ansi.bgTab(` ${t.label} `) : ansi.dim(` ${t.label} `)))
      .join('  ')
    const filterBadge = searchMode
      ? `  ${ansi.brightYellow(`/${filterText}▏`)}`
      : filterText
        ? `  ${ansi.yellow(`筛选: "${filterText}"`)} ${ansi.dim('(Esc 清除)')}`
        : ''
    out.push(` ${tabLine}${filterBadge}`)
    out.push(ansi.gray('─'.repeat(cols)))

    // Scrollable list area
    const bodyHeight = Math.max(5, rowsHeight - 6)
    if (activeRowIdx >= 0) {
      if (activeRowIdx < scrollTop) scrollTop = Math.max(0, activeRowIdx - 1)
      if (activeRowIdx >= scrollTop + bodyHeight) scrollTop = activeRowIdx - bodyHeight + 1
    } else {
      scrollTop = 0
    }
    scrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, listRows.length - bodyHeight)))

    if (listRows.length === 0) {
      out.push(`  ${ansi.dim(filterText ? `没有匹配 "${filterText}" 的文档` : '当前视图暂无条目')}`)
    } else {
      const visible = listRows.slice(scrollTop, scrollTop + bodyHeight)
      for (let i = 0; i < visible.length; i++) {
        const realIdx = scrollTop + i
        const row = visible[i]
        const selected = realIdx === activeRowIdx

        if (row.kind === 'header') {
          out.push(
            ` ${ansi.brightCyan('●')} ${ansi.bold(row.label)} ${row.meta ? ansi.dim(`(${row.meta})`) : ''}`,
          )
          continue
        }

        const pointer = selected ? ansi.brightCyan('▶') : ' '
        let lineContent = ''

        if (row.kind === 'item') {
          const act = padWidth(colorAction(row.action, row.uncommitted, ansi), 8)
          const cat = colorCategory(row.category, ansi)
          const nameCol = padWidth(clipWidth(row.rel.replace(/^docs\//, ''), 42), 42)
          const remain = Math.max(12, cols - 64)
          const desc = clipWidth(row.detail || row.title, remain)
          lineContent = `${pointer} ${act} ${cat} ${selected ? ansi.bold(ansi.white(nameCol)) : ansi.white(nameCol)} ${ansi.dim(desc)}`
        } else if (row.kind === 'plan') {
          const p = row.plan
          const daysStr = p.uncommitted
            ? ansi.brightYellow('未提交')
            : p.staleSeverity === 3
              ? ansi.red(`${String(p.idleDays).padStart(2, ' ')}天前`)
              : p.staleSeverity === 2
                ? ansi.yellow(`${String(p.idleDays).padStart(2, ' ')}天前`)
                : p.staleSeverity === 1
                  ? ansi.green('可归档')
                  : ansi.brightGreen(`${String(p.idleDays).padStart(2, ' ')}天前`)
          const nameCol = padWidth(clipWidth(p.name, 40), 40)
          const barCol = padWidth(renderProgressBar(p.done, p.pending, ansi, 6), 19)
          const remain = Math.max(10, cols - 72)
          const titleCol = clipWidth(p.title, remain)
          lineContent = `${pointer} ${padWidth(daysStr, 7)} ${selected ? ansi.bold(ansi.white(nameCol)) : ansi.white(nameCol)} ${barCol} ${ansi.dim(titleCol)}`
        }

        out.push(selected ? ansi.bgSel(padWidth(` ${lineContent}`, cols)) : ` ${lineContent}`)
      }
    }

    while (out.length < rowsHeight - 2) out.push('')
    out.push(ansi.gray('─'.repeat(cols)))

    const posInfo = selectable.length > 0 ? `${cursor + 1}/${selectable.length}` : '0/0'
    const helpBar = searchMode
      ? `${ansi.brightYellow('搜索模式')} 输入关键词实时筛选 · ${ansi.cyan('Enter')} 确认 · ${ansi.cyan('Esc')} 取消`
      : `${ansi.dim(posInfo)}  ${ansi.cyan('↑↓/jk')} 移动  ${ansi.cyan('Tab/1-3')} 切换  ${ansi.cyan('Enter')} 预览  ${ansi.cyan('o')} 打开  ${ansi.cyan('/')} 搜索  ${ansi.cyan('r')} 刷新  ${ansi.cyan('q')} 退出`
    out.push(` ${helpBar}${toast ? `   ${ansi.green(toast)}` : ''}`)

    process.stdout.write(`\x1b[H\x1b[2J${out.join('\n')}`)
  }

  const getSelectedRel = () => {
    const listRows = buildTabItems(tab, state, filterText)
    const selectable = getSelectableIndices(listRows)
    const idx = selectable[cursor]
    if (idx === undefined) return null
    const row = listRows[idx]
    if (row.kind === 'item') return { rel: row.rel, title: row.title }
    if (row.kind === 'plan') return { rel: row.plan.rel, title: row.plan.title }
    return null
  }

  const cleanup = () => {
    if (toastTimer) clearTimeout(toastTimer)
    process.stdout.off('resize', render)
    process.stdin.off('keypress', onKeypress)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write('\x1b[?25h\x1b[?1049l')
  }

  const onKeypress = (str, key = {}) => {
    if (key.ctrl && key.name === 'c') {
      cleanup()
      process.exit(0)
    }

    // 预览模式按键
    if (preview) {
      const pageStep = Math.max(5, (process.stdout.rows || 28) - 8)
      if (key.name === 'escape' || key.name === 'q' || key.name === 'backspace') {
        preview = null
      } else if (key.name === 'up' || str === 'k') {
        preview.scroll = Math.max(0, preview.scroll - 1)
      } else if (key.name === 'down' || str === 'j') {
        preview.scroll += 1
      } else if (key.name === 'pageup' || str === 'u') {
        preview.scroll = Math.max(0, preview.scroll - pageStep)
      } else if (key.name === 'pagedown' || str === 'd' || key.name === 'space') {
        preview.scroll += pageStep
      } else if (str === 'g') {
        preview.scroll = 0
      } else if (str === 'G') {
        preview.scroll = 999999
      } else if (str === 't') {
        preview.todoOnly = !preview.todoOnly
        preview.scroll = 0
      } else if (str === 'o') {
        const abs = resolve(rootDir, preview.rel)
        if (existsSync(abs) && openInEditor(abs)) setToast(`已打开 ${preview.rel}`)
      }
      render()
      return
    }

    // 搜索输入模式
    if (searchMode) {
      if (key.name === 'return') {
        searchMode = false
      } else if (key.name === 'escape') {
        searchMode = false
        filterText = ''
        cursor = 0
      } else if (key.name === 'backspace') {
        filterText = filterText.slice(0, -1)
        cursor = 0
      } else if (str && !key.ctrl && !key.meta && str.length >= 1 && str >= ' ') {
        filterText += str
        cursor = 0
      }
      render()
      return
    }

    // 常规浏览模式
    const listRows = buildTabItems(tab, state, filterText)
    const selectable = getSelectableIndices(listRows)
    const pageStep = Math.max(5, (process.stdout.rows || 28) - 10)

    if (str === 'q') {
      cleanup()
      return
    }
    if (key.name === 'escape') {
      if (filterText) {
        filterText = ''
        cursor = 0
      } else {
        cleanup()
        return
      }
    } else if (key.name === 'up' || str === 'k') {
      cursor = Math.max(0, cursor - 1)
    } else if (key.name === 'down' || str === 'j') {
      cursor = Math.min(Math.max(0, selectable.length - 1), cursor + 1)
    } else if (key.name === 'pageup') {
      cursor = Math.max(0, cursor - pageStep)
    } else if (key.name === 'pagedown') {
      cursor = Math.min(Math.max(0, selectable.length - 1), cursor + pageStep)
    } else if (str === 'g') {
      cursor = 0
    } else if (str === 'G') {
      cursor = Math.max(0, selectable.length - 1)
    } else if (key.name === 'tab' || key.name === 'right' || str === 'l') {
      tab = (tab + 1) % 3
      cursor = 0
      scrollTop = 0
    } else if (key.name === 'left' || str === 'h') {
      tab = (tab + 2) % 3
      cursor = 0
      scrollTop = 0
    } else if (str === '1' || str === '2' || str === '3') {
      tab = Number(str) - 1
      cursor = 0
      scrollTop = 0
    } else if (str === '/') {
      searchMode = true
    } else if (str === 'r') {
      state = loadState()
      setToast(`已刷新 (${state.nowLabel.slice(11)})`)
    } else if (str === 'o') {
      const sel = getSelectedRel()
      if (sel) {
        const abs = resolve(rootDir, sel.rel)
        if (existsSync(abs) && openInEditor(abs)) {
          setToast(`已打开 ${sel.rel}`)
        } else {
          setToast(`文件不存在: ${sel.rel}`)
        }
      }
    } else if (key.name === 'return' || key.name === 'space') {
      const sel = getSelectedRel()
      if (sel) {
        const abs = resolve(rootDir, sel.rel)
        if (existsSync(abs)) {
          const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
          preview = { rel: sel.rel, title: sel.title, lines, scroll: 0, todoOnly: false }
        } else {
          setToast(`文件已删除: ${sel.rel}`)
        }
      }
    }

    render()
  }

  process.stdout.write('\x1b[?1049h\x1b[?25l')
  emitKeypressEvents(process.stdin)
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.on('keypress', onKeypress)
  process.stdout.on('resize', render)

  render()
}
