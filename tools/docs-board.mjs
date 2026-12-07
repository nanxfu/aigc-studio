#!/usr/bin/env node
/**
 * 零依赖开发规划看板生成器：
 * 自动读取 Git 历史、工作区未提交变动与 docs/ 内容，
 * 生成 docs/BOARD.md 并在终端打印按天时间线与防遗忘提醒。
 *
 * 用法：
 *   npm run docs:board
 *   npm run docs:board -- --days 30
 *   npm run docs:board -- --date 2026-12-06
 *   npm run docs:board -- --stale 5
 *   npm run docs:board -- --no-write
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { printPrettySummary, runInteractiveTui } from './docs-board-ui.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS_DIR = resolve(ROOT, 'docs')
const BOARD_REL = 'docs/BOARD.md'
const BOARD_PATH = resolve(ROOT, BOARD_REL)

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function parseArgs(argv) {
  const opts = {
    days: 14,
    date: null,
    stale: 3,
    write: true,
    includeArchive: false,
    plain: false,
    noColor: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--no-write') {
      opts.write = false
    } else if (arg === '--plain' || arg === '--no-tui') {
      opts.plain = true
    } else if (arg === '--no-color') {
      opts.noColor = true
    } else if (arg === '--all') {
      opts.includeArchive = true
    } else if (arg === '--days' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10)
      if (Number.isFinite(n) && n > 0) opts.days = n
    } else if (arg === '--stale' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10)
      if (Number.isFinite(n) && n >= 0) opts.stale = n
    } else if (arg === '--date' && argv[i + 1]) {
      opts.date = argv[++i].trim()
    }
  }
  return opts
}

function printHelp() {
  console.log(`用法: node tools/docs-board.mjs [选项]

选项:
  --days <N>          时间线展示最近 N 天（默认 14）
  --date <YYYY-MM-DD> 仅筛选指定日期的变更时间线
  --stale <N>         进行中规划超过 N 天未更新则触发防遗忘提醒（默认 3）
  --all               时间线中展开 docs/archive/ 归档文档
  --no-write          仅在终端展示，不写入 docs/BOARD.md
  --plain / --no-tui  仅打印美化静态速览并退出（不进入交互模式）
  --no-color          关闭 ANSI 色彩输出
  -h, --help          显示帮助`)
}

function runGit(args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return ''
  }
}

function toPosix(p) {
  return p.split('\\').join('/')
}

function formatLocalDate(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatLocalDateTime(date) {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${formatLocalDate(date)} ${hh}:${mm}`
}

function getWeekday(dateStr) {
  const parts = dateStr.split('-').map(Number)
  if (parts.length !== 3 || parts.some(Number.isNaN)) return ''
  const dt = new Date(parts[0], parts[1] - 1, parts[2])
  return WEEKDAYS[dt.getDay()] ?? ''
}

function daysBetween(dateStr, nowDate) {
  if (!dateStr) return null
  const parts = dateStr.split('-').map(Number)
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null
  const then = new Date(parts[0], parts[1] - 1, parts[2])
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  return Math.max(0, Math.round((today - then) / 86_400_000))
}

function walkMarkdownFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'assets' || entry.name === 'node_modules') continue
      walkMarkdownFiles(abs, acc)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      const rel = toPosix(relative(ROOT, abs))
      if (rel === BOARD_REL) continue
      acc.push(rel)
    }
  }
  return acc
}

function classifyDoc(relPath) {
  if (relPath.startsWith('docs/plans/')) return '规划'
  if (relPath.startsWith('docs/releases/')) return '发版'
  if (relPath.startsWith('docs/archive/')) return '归档'
  return '核心'
}

function parseDocContent(relPath) {
  const abs = resolve(ROOT, relPath)
  if (!existsSync(abs)) {
    return { title: posix.basename(relPath), done: 0, pending: 0, statusNote: '' }
  }
  const text = readFileSync(abs, 'utf8')
  const lines = text.split(/\r?\n/)

  let title = ''
  let statusNote = ''
  let done = 0
  let pending = 0
  let inFence = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (!title) {
      const h1 = line.match(/^#{1,2}\s+(.+?)\s*$/)
      if (h1) title = h1[1].replace(/`|\*\*|\*/g, '').trim()
    }

    if (!statusNote && i < 25) {
      const statusMatch = line.match(/^>\s*\*\*状态[：:]?\*\*[：:]?\s*(.+)$/)
      if (statusMatch) {
        statusNote = statusMatch[1].replace(/`|\*\*|\*/g, '').trim()
      } else {
        const altMatch = line.match(/^>\s*\*\*状态[：:]\s*(.+?)\*\*\s*$/)
        if (altMatch) statusNote = altMatch[1].replace(/`|\*\*|\*/g, '').trim()
      }
    }

    if (/^\s*[-*+]\s+\[[xX]\]\s+/.test(line)) {
      done++
    } else if (/^\s*[-*+]\s+\[\s\]\s+/.test(line)) {
      pending++
    }
  }

  if (statusNote.length > 38) statusNote = `${statusNote.slice(0, 37)}…`

  return {
    title: title || posix.basename(relPath),
    done,
    pending,
    statusNote,
  }
}

function parseWorkingTree() {
  const raw = runGit(['status', '--porcelain=v1', '-uall', '--', 'docs/'])
  const items = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    const code = line.slice(0, 2)
    let filePart = line.slice(3).trim()
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim()
    }
    const rel = toPosix(filePart.replace(/^"|"$/g, ''))
    if (!rel.toLowerCase().endsWith('.md') || rel === BOARD_REL) continue

    let action = '修改'
    if (code === '??' || code.includes('A')) action = '新增'
    else if (code.includes('D')) action = '删除'
    else if (code.includes('R')) action = '重命名'

    const abs = resolve(ROOT, rel)
    const mtime = existsSync(abs) ? formatLocalDateTime(statSync(abs).mtime) : ''
    items.push({ rel, action, category: classifyDoc(rel), code: code.trim() || 'M', mtime })
  }
  return items
}

function isMechanicalCommit(subject) {
  return /\bnormalize\s+crlf\b|\bline\s+endings?\b/i.test(subject)
}

function parseGitHistory() {
  const raw = runGit([
    'log',
    '-M',
    '--name-status',
    '--date=format-local:%Y-%m-%d',
    '--pretty=format:__COMMIT__|%h|%ad|%aI|%s',
    '--',
    'docs/',
  ])

  /** @type {Map<string, string>} 历史路径 -> 当前路径 */
  const pathAlias = new Map()
  /** @type {Map<string, { createdAt: string, updatedAt: string, updatedIso: string, commits: number, lastHash: string, lastSubject: string }>} */
  const fileStats = new Map()
  /** @type {Array<{ hash: string, date: string, iso: string, subject: string, mechanical: boolean, files: Array<{ status: string, score: number, rel: string, from?: string }> }>} */
  const commits = []

  let current = null
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('__COMMIT__|')) {
      const parts = line.split('|')
      const hash = parts[1]
      const date = parts[2]
      const iso = parts[3]
      const subject = parts.slice(4).join('|')
      current = {
        hash,
        date,
        iso,
        subject,
        mechanical: isMechanicalCommit(subject),
        files: [],
      }
      commits.push(current)
      continue
    }
    if (!current) continue

    const cols = line.split('\t')
    if (cols.length < 2) continue
    const rawStatus = cols[0]
    const status = rawStatus[0]
    const score = Number.parseInt(rawStatus.slice(1), 10) || 0
    const rawRel = toPosix(status === 'R' || status === 'C' ? cols[2] : cols[1])
    const rawFrom = status === 'R' || status === 'C' ? toPosix(cols[1]) : undefined

    const canonicalRel = pathAlias.get(rawRel) ?? rawRel
    if (status === 'R' && rawFrom) {
      pathAlias.set(rawFrom, canonicalRel)
    }

    if (!canonicalRel.toLowerCase().endsWith('.md') || canonicalRel === BOARD_REL) continue

    const isPureRename = status === 'R' && score >= 90
    current.files.push({ status, score, rel: canonicalRel, from: rawFrom })

    // 纯路径移动（R100）和纯换行符规范化不刷新「实质内容最后更新时间」
    const existing = fileStats.get(canonicalRel)
    if (!existing) {
      if (!isPureRename && !current.mechanical) {
        fileStats.set(canonicalRel, {
          createdAt: current.date,
          updatedAt: current.date,
          updatedIso: current.iso,
          commits: 1,
          lastHash: current.hash,
          lastSubject: current.subject,
        })
      }
    } else {
      existing.createdAt = current.date
      if (!isPureRename && !current.mechanical) {
        existing.commits += 1
      }
    }
  }

  return { fileStats, commits }
}

function buildDailyTimeline(commits, workingTree, nowDate, opts) {
  const cutoffDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  cutoffDate.setDate(cutoffDate.getDate() - (opts.days - 1))
  const cutoffStr = formatLocalDate(cutoffDate)

  /** @type {Map<string, Map<string, { rel: string, action: string, category: string, hashes: string[], subjects: string[], uncommitted: boolean }>>} */
  const byDate = new Map()

  const ensureDayFile = (date, rel, action, uncommitted) => {
    if (!byDate.has(date)) byDate.set(date, new Map())
    const dayMap = byDate.get(date)
    if (!dayMap.has(rel)) {
      dayMap.set(rel, {
        rel,
        action,
        category: classifyDoc(rel),
        hashes: [],
        subjects: [],
        uncommitted,
      })
    }
    return dayMap.get(rel)
  }

  // 1) 未提交变动归入今天
  const todayStr = formatLocalDate(nowDate)
  if (!opts.date || opts.date === todayStr) {
    for (const item of workingTree) {
      const category = classifyDoc(item.rel)
      if (!opts.includeArchive && category === '归档') continue
      const entry = ensureDayFile(todayStr, item.rel, item.action, true)
      entry.uncommitted = true
      if (item.action === '新增') entry.action = '新增'
      entry.subjects.push(`未提交（${item.code}）`)
    }
  }

  // 2) Git 历史按天聚合
  for (const commit of commits) {
    if (opts.date) {
      if (commit.date !== opts.date) continue
    } else if (commit.date < cutoffStr) {
      break
    }
    if (!opts.includeArchive && commit.mechanical) continue

    for (const f of commit.files) {
      const category = classifyDoc(f.rel)
      if (!opts.includeArchive && category === '归档') continue
      if (!opts.includeArchive && f.status === 'R' && f.score >= 90) continue

      let action = '修改'
      if (f.status === 'A') action = '新增'
      else if (f.status === 'D') action = '删除'
      else if (f.status === 'R') action = '重命名'

      const entry = ensureDayFile(commit.date, f.rel, action, false)
      // 同一天里如果包含创建，则标记为新增
      if (action === '新增') entry.action = '新增'
      if (!entry.hashes.includes(commit.hash)) entry.hashes.push(commit.hash)
      if (entry.subjects.length < 2 && !entry.subjects.includes(commit.subject)) {
        entry.subjects.push(commit.subject)
      }
    }
  }

  // 排序：日期倒序；当天内按「未提交 > 新增 > 修改 > 其他」、再按分类与路径
  const actionRank = { 新增: 0, 修改: 1, 重命名: 2, 删除: 3 }
  const categoryRank = { 规划: 0, 核心: 1, 发版: 2, 归档: 3 }

  return [...byDate.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, map]) => {
      const items = [...map.values()].sort((a, b) => {
        if (a.uncommitted !== b.uncommitted) return a.uncommitted ? -1 : 1
        const ar = (actionRank[a.action] ?? 9) - (actionRank[b.action] ?? 9)
        if (ar !== 0) return ar
        const cr = (categoryRank[a.category] ?? 9) - (categoryRank[b.category] ?? 9)
        if (cr !== 0) return cr
        return a.rel.localeCompare(b.rel)
      })
      return { date, weekday: getWeekday(date), items }
    })
}

function readReadmeReferencedPlans() {
  const readmePath = resolve(DOCS_DIR, 'README.md')
  if (!existsSync(readmePath)) return new Set()
  const text = readFileSync(readmePath, 'utf8')
  const set = new Set()
  for (const match of text.matchAll(/plans\/([A-Za-z0-9_.-]+\.md)/g)) {
    set.add(`docs/plans/${match[1]}`)
  }
  return set
}

function docLinkFromBoard(relPath) {
  return toPosix(relative(DOCS_DIR, resolve(ROOT, relPath)))
}

function escapeMdCell(str) {
  return String(str ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function truncate(str, max) {
  if (!str) return ''
  return str.length > max ? `${str.slice(0, max - 1)}…` : str
}

function renderProgress(done, pending) {
  const total = done + pending
  if (total === 0) return '—'
  const pct = Math.round((done / total) * 100)
  return `${done}/${total} (${pct}%)`
}

function actionBadge(action, uncommitted) {
  const prefix = uncommitted ? '📝 ' : ''
  if (action === '新增') return `${prefix}🆕 新增`
  if (action === '删除') return `${prefix}🗑️ 删除`
  if (action === '重命名') return `${prefix}🔀 重命名`
  return `${prefix}✏️ 修改`
}

function buildPlanRows(allDocs, fileStats, workingTreeMap, readmePlans, nowDate, staleDays) {
  const todayStr = formatLocalDate(nowDate)
  const plans = allDocs.filter((rel) => rel.startsWith('docs/plans/'))

  return plans
    .map((rel) => {
      const meta = parseDocContent(rel)
      const git = fileStats.get(rel)
      const wt = workingTreeMap.get(rel)

      let updatedAt = git?.updatedAt ?? ''
      let createdAt = git?.createdAt ?? ''
      if (wt) {
        updatedAt = todayStr
        if (!createdAt) createdAt = todayStr
      } else if (!updatedAt) {
        const st = statSync(resolve(ROOT, rel))
        updatedAt = formatLocalDate(st.mtime)
        createdAt = updatedAt
      }

      const idleDays = daysBetween(updatedAt, nowDate) ?? 0
      const inReadme = readmePlans.has(rel)
      const totalTasks = meta.done + meta.pending

      let health = '🟢 近期活跃'
      let staleSeverity = 0 // 0=active, 1=ready-to-archive, 2=dormant-no-checklist, 3=dormant-with-todos

      if (wt) {
        health = wt.action === '新增' ? '📝 未提交新规划' : '📝 未提交修改'
      } else if (totalTasks > 0 && meta.pending === 0) {
        health =
          idleDays >= staleDays
            ? `✅ 待办已清（${idleDays}天未动，可归档）`
            : '✅ 待办已清（可归档）'
        staleSeverity = 1
      } else if (idleDays >= staleDays) {
        if (meta.pending > 0) {
          health = `🔴 休眠 ${idleDays}天 · 剩 ${meta.pending} 项待办`
          staleSeverity = 3
        } else {
          health = `🟡 休眠 ${idleDays}天`
          staleSeverity = 2
        }
      }

      const hints = []
      if (!inReadme) hints.push('未登记 README')
      if (meta.statusNote) hints.push(meta.statusNote)

      return {
        rel,
        name: posix.basename(rel),
        title: meta.title,
        done: meta.done,
        pending: meta.pending,
        totalTasks,
        createdAt,
        updatedAt,
        idleDays,
        commits: git?.commits ?? 0,
        lastSubject: wt ? `工作区${wt.action}（未提交）` : (git?.lastSubject ?? ''),
        inReadme,
        health,
        staleSeverity,
        hints,
        uncommitted: Boolean(wt),
      }
    })
    .sort((a, b) => {
      if (a.uncommitted !== b.uncommitted) return a.uncommitted ? -1 : 1
      if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt)
      return a.rel.localeCompare(b.rel)
    })
}

function renderMarkdown({ nowDate, opts, workingTree, timeline, planRows, metaCache }) {
  const stalePlans = planRows
    .filter((p) => p.staleSeverity >= 2)
    .sort((a, b) => b.staleSeverity - a.staleSeverity || b.idleDays - a.idleDays)

  const readyArchive = planRows.filter((p) => p.staleSeverity === 1)
  const activeCount = planRows.filter((p) => p.staleSeverity === 0).length

  const lines = []
  lines.push('# AIGC Studio 开发文档看板')
  lines.push('')
  lines.push(
    `> 自动生成于 **${formatLocalDateTime(nowDate)}** · 数据源：\`git status\` + \`git log\` + \`docs/\` 实时扫描（**请勿手动编辑**，执行 \`npm run docs:board\` 一键刷新）。`,
  )
  lines.push('')
  lines.push(
    `- **进行中规划（\`docs/plans/\`）**：\`${planRows.length}\` 篇（近期活跃 \`${activeCount}\` · 休眠防遗忘 \`${stalePlans.length}\` · 待办已清可归档 \`${readyArchive.length}\`）`,
  )
  lines.push(`- **工作区未提交文档**：\`${workingTree.length}\` 篇`)
  lines.push(
    opts.date
      ? `- **时间线范围**：仅显示 \`${opts.date}\`（共 \`${timeline.reduce((s, d) => s + d.items.length, 0)}\` 条变更）`
      : `- **时间线范围**：最近 \`${opts.days}\` 天（活跃 \`${timeline.length}\` 天，防遗忘阈值 \`${opts.stale}\` 天）`,
  )
  lines.push('')

  // 一、工作区未提交变动
  lines.push('## 一、工作区未提交变动（Working Tree）')
  lines.push('')
  if (workingTree.length === 0) {
    lines.push('_当前 `docs/` 无未提交改动。_')
  } else {
    lines.push('| 状态 | 文档 | 分类 | 标题 | 本地修改时间 |')
    lines.push('| :--- | :--- | :--- | :--- | :--- |')
    for (const item of workingTree) {
      const meta = metaCache(item.rel)
      const exists = existsSync(resolve(ROOT, item.rel))
      const label = exists
        ? `[${posix.basename(item.rel)}](${docLinkFromBoard(item.rel)})`
        : `\`${posix.basename(item.rel)}\``
      lines.push(
        `| ${actionBadge(item.action, true)} | ${label} | ${classifyDoc(item.rel)} | ${escapeMdCell(truncate(meta.title, 48))} | ${item.mtime || '—'} |`,
      )
    }
  }
  lines.push('')

  // 二、防遗忘提醒
  lines.push(`## 二、防遗忘提醒（\`docs/plans/\` 超过 ${opts.stale} 天未更新）`)
  lines.push('')
  if (stalePlans.length === 0 && readyArchive.length === 0) {
    lines.push(`_目前所有进行中规划均在最近 ${opts.stale} 天内活跃，暂无遗忘风险。_`)
  } else {
    lines.push('| 提醒 | 规划文档 | 任务进度 | 最后更新 | 最近一次提交 |')
    lines.push('| :--- | :--- | :--- | :--- | :--- |')
    for (const p of [...stalePlans, ...readyArchive]) {
      lines.push(
        `| ${p.health} | [${p.name}](${docLinkFromBoard(p.rel)})<br/><sub>${escapeMdCell(truncate(p.title, 44))}</sub> | ${renderProgress(p.done, p.pending)} | ${p.updatedAt}（${p.idleDays}天前） | ${escapeMdCell(truncate(p.lastSubject, 48))} |`,
      )
    }
  }
  lines.push('')

  // 三、按天变更时间线
  const timelineHeading = opts.date
    ? `## 三、按天变更时间线（${opts.date}）`
    : `## 三、按天变更时间线（最近 ${opts.days} 天${opts.includeArchive ? '，含归档' : '，不含归档'}）`
  lines.push(timelineHeading)
  lines.push('')

  if (timeline.length === 0) {
    lines.push('_该时间范围内没有匹配的文档变更记录。_')
    lines.push('')
  } else {
    for (const day of timeline) {
      const addedCount = day.items.filter((i) => i.action === '新增').length
      const modifiedCount = day.items.filter((i) => i.action === '修改').length
      const summaryParts = []
      if (addedCount > 0) summaryParts.push(`新增 ${addedCount}`)
      if (modifiedCount > 0) summaryParts.push(`修改 ${modifiedCount}`)
      const summary = summaryParts.length > 0 ? `（${summaryParts.join(' · ')}）` : ''

      lines.push(`### ${day.date} ${day.weekday}${summary}`)
      lines.push('')
      lines.push('| 动作 | 分类 | 文档 | 变更说明 |')
      lines.push('| :--- | :--- | :--- | :--- |')
      for (const item of day.items) {
        const meta = metaCache(item.rel)
        const exists = existsSync(resolve(ROOT, item.rel))
        const link = exists
          ? `[${posix.basename(item.rel)}](${docLinkFromBoard(item.rel)})`
          : `~~\`${posix.basename(item.rel)}\`~~`
        const desc = item.subjects.join('；')
        const hashSuffix = item.hashes.length > 0 ? ` (\`${item.hashes[0]}\`)` : ''
        lines.push(
          `| ${actionBadge(item.action, item.uncommitted)} | ${item.category} | ${link}<br/><sub>${escapeMdCell(truncate(meta.title, 42))}</sub> | ${escapeMdCell(truncate(desc, 56))}${hashSuffix} |`,
        )
      }
      lines.push('')
    }
  }

  // 四、进行中规划全览
  lines.push('## 四、进行中规划全览（`docs/plans/`，按最近活跃倒序）')
  lines.push('')
  lines.push('| 规划文档 | 状态 | 任务进度 | 最近活跃 | 创建日期 | 备注 |')
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |')
  for (const p of planRows) {
    const recentLabel = p.uncommitted ? '今天（未提交）' : `${p.updatedAt}（${p.idleDays}天前）`
    lines.push(
      `| [${p.name}](${docLinkFromBoard(p.rel)})<br/><sub>${escapeMdCell(truncate(p.title, 42))}</sub> | ${p.health} | ${renderProgress(p.done, p.pending)} | ${recentLabel} | ${p.createdAt || '—'} | ${escapeMdCell(p.hints.join(' · ') || '—')} |`,
    )
  }
  lines.push('')

  return `${lines.join('\n')}`
}

function loadBoardState(opts) {
  const nowDate = new Date()
  const allDocs = walkMarkdownFiles(DOCS_DIR)
  const workingTree = parseWorkingTree()
  const workingTreeMap = new Map(workingTree.map((item) => [item.rel, item]))
  const { fileStats, commits } = parseGitHistory()
  const readmePlans = readReadmeReferencedPlans()

  const metaMap = new Map()
  const metaCache = (rel) => {
    if (!metaMap.has(rel)) metaMap.set(rel, parseDocContent(rel))
    return metaMap.get(rel)
  }

  const timeline = buildDailyTimeline(commits, workingTree, nowDate, opts)
  const planRows = buildPlanRows(
    allDocs,
    fileStats,
    workingTreeMap,
    readmePlans,
    nowDate,
    opts.stale,
  )

  if (opts.write) {
    const markdown = renderMarkdown({ nowDate, opts, workingTree, timeline, planRows, metaCache })
    writeFileSync(BOARD_PATH, markdown, 'utf8')
  }

  return {
    nowDate,
    nowLabel: formatLocalDateTime(nowDate),
    opts,
    workingTree,
    timeline,
    planRows,
    metaCache,
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.plain)
  if (isInteractive) {
    runInteractiveTui({
      loadState: () => loadBoardState(opts),
      rootDir: ROOT,
      boardRel: BOARD_REL,
    })
    return
  }

  const state = loadBoardState(opts)
  const useColor =
    !opts.noColor &&
    !process.env.NO_COLOR &&
    (Boolean(process.stdout.isTTY) || process.env.FORCE_COLOR === '1')
  printPrettySummary(state, { useColor, boardRel: BOARD_REL })
}

main()
