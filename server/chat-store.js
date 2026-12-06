/**
 * 创作助手对话历史存储：`<workspace>/.aigc-studio/chat.json`。
 *
 * 按工作区落盘持久化，解决 Electron 每次启动端口变化导致浏览器 storage 失效的问题；
 * 读取与写入任何异常都不会阻塞出图主链路。
 */

import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { CHAT_HISTORY } from '../shared/contract.js'
import { storedChatMessage } from '../shared/chat-history.js'
import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'
import { META_DIR, workspaceRoot } from './paths.js'
import { isPlainObject } from './utils/object.js'

const CHAT_FILE = 'chat.json'
const TEMP_PREFIX = `${CHAT_FILE}.tmp-`
// 读与写共用同一串行队列：读取/删除损坏文件时绝不能碰到另一个写入中的 .tmp-*。
const serialize = createSerialQueue()

/** 对话历史文件的绝对路径。 */
export function chatHistoryPath(ctx) {
  return join(workspaceRoot(ctx), META_DIR, CHAT_FILE)
}

function settledStage(stage) {
  return stage === 'running' || stage === 'pending' ? 'done' : stage
}

/** 归一待落盘的消息列表：保留已完成的本地图片任务，剔除活动任务，收敛中断态并保留最近 N 条。 */
export function normalizeStoredChatMessages(raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isPlainObject(item)) continue
    const next = storedChatMessage(item)
    if (!next) continue
    if (next.stage !== undefined) next.stage = settledStage(next.stage)
    out.push(next)
  }
  return out.slice(-CHAT_HISTORY.maxMessages)
}

const CHAT_ENVELOPE_PREFIX = `{"version":${CHAT_HISTORY.version},"messages":[`
const CHAT_ENVELOPE_SUFFIX = ']}\n'
const CHAT_ENVELOPE_BYTES = Buffer.byteLength(CHAT_ENVELOPE_PREFIX, 'utf8') + Buffer.byteLength(CHAT_ENVELOPE_SUFFIX, 'utf8')

/** O(M) 后缀和预算裁剪：每条消息至多 JSON.stringify 一次，按 UTF-8 字节预算从尾部贪心保留。 */
export function serializeWithinBudget(messages) {
  const n = messages.length
  if (n === 0) return { messages: [], text: '' }
  const maxBytes = CHAT_HISTORY.maxBytes
  let usedBytes = CHAT_ENVELOPE_BYTES
  const keptJson = []
  let startIndex = n
  for (let i = n - 1; i >= 0; i -= 1) {
    const serialized = JSON.stringify(messages[i])
    const itemBytes = Buffer.byteLength(serialized, 'utf8') + (keptJson.length > 0 ? 1 : 0)
    if (usedBytes + itemBytes > maxBytes) break
    usedBytes += itemBytes
    keptJson.push(serialized)
    startIndex = i
  }
  if (keptJson.length === 0) return { messages: [], text: '' }
  keptJson.reverse()
  return {
    messages: startIndex === 0 ? messages : messages.slice(startIndex),
    text: `${CHAT_ENVELOPE_PREFIX}${keptJson.join(',')}${CHAT_ENVELOPE_SUFFIX}`,
  }
}

async function readChatUnlocked(ctx) {
  const path = chatHistoryPath(ctx)
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return []
  if (info.size > CHAT_HISTORY.maxBytes) {
    await rm(path, { force: true }).catch(() => {})
    return []
  }

  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }

  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  if (!isPlainObject(parsed) || parsed.version !== CHAT_HISTORY.version || !Array.isArray(parsed.messages)) {
    await rm(path, { force: true }).catch(() => {})
    return []
  }
  return normalizeStoredChatMessages(parsed.messages)
}

async function writeChatUnlocked(ctx, rawMessages) {
  const path = chatHistoryPath(ctx)
  const normalized = normalizeStoredChatMessages(rawMessages)
  const fitted = serializeWithinBudget(normalized)
  if (fitted.messages.length === 0) {
    await rm(path, { force: true }).catch(() => {})
    return []
  }

  await writeFileAtomic(path, fitted.text, {
    ensureDir: true,
    dirMode: 0o700,
    fileMode: 0o600,
    cleanStale: true,
    tempPrefix: TEMP_PREFIX,
    encoding: 'utf8',
  })
  return fitted.messages
}

/** 读取当前工作区的对话历史（损坏或超限回落空数组，不抛异常）。 */
export function readChatHistory(ctx) {
  return serialize(() => readChatUnlocked(ctx))
}

/** 原子写入当前工作区的对话历史；空数组等价清空文件。 */
export function writeChatHistory(ctx, messages) {
  return serialize(() => writeChatUnlocked(ctx, messages))
}
