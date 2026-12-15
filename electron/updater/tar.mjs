/**
 * 纯 Node `.tar.gz` 确定性打包与安全解压工具（USTAR + PAX，不依赖第三方包或系统 tar 命令）。
 *
 * 设计约束（docs/plans/HOT_AND_COLD_UPDATE_PLAN.md §0.2 / §3.1）：
 *  - 只用 Node 内置 `node:zlib`、`node:fs/promises` 与 `node:path`；
 *  - 打包：按路径字典序排列、固定 mtime=0 与 gzip OS 字节，保证跨平台逐字节可复现；
 *    路径超长或含非 ASCII 字符自动生成 PAX `x` 扩展头；
 *  - 解压：校验 USTAR 校验和、拒绝符号链接/硬链接/设备文件、拒绝 `..` / 绝对路径 / 盘符路径、
 *    限制压缩体积（64 MiB）、解压总字节（256 MiB）与文件总数（10,000），防止路径穿越与压缩炸弹。
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import {
  HOT_BUNDLE_EXTRACT_MAX_BYTES,
  HOT_BUNDLE_EXTRACT_MAX_FILES,
  HOT_BUNDLE_MAX_BYTES,
} from './shell-abi.mjs'

const BLOCK_SIZE = 512
const SKIP_DIR_NAMES = new Set(['__pycache__', '.git', 'node_modules'])
const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db'])

function isSkippedFile(name) {
  if (SKIP_FILE_NAMES.has(name)) return true
  if (name.endsWith('.pyc') || name.endsWith('.map')) return true
  return false
}

/** 递归收集目录下待打包条目（返回 posix 相对路径）。 */
async function walkDirectory(absDir, relPrefix, out) {
  const entries = await readdir(absDir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const absPath = join(absDir, entry.name)
    const relPath = posix.join(relPrefix, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue
      await walkDirectory(absPath, relPath, out)
      continue
    }
    if (entry.isFile()) {
      if (isSkippedFile(entry.name)) continue
      const data = await readFile(absPath)
      out.push({ name: relPath, data, mode: 0o644 })
    }
  }
}

/**
 * 从项目根目录按白名单收集热更新业务包条目。
 *
 * @param {string} rootDir
 * @param {{ dirs?: readonly string[], files?: readonly string[] }} options
 * @returns {Promise<Array<{ name: string, data: Buffer, mode: number }>>}
 */
export async function collectHotBundleEntries(rootDir, { dirs = [], files = [] } = {}) {
  const collected = []
  for (const relFile of files) {
    const absPath = join(rootDir, relFile)
    const info = await stat(absPath)
    if (!info.isFile()) throw new Error(`热更新必需文件不存在：${relFile}`)
    collected.push({ name: relFile.replace(/\\/g, '/'), data: await readFile(absPath), mode: 0o644 })
  }
  for (const relDir of dirs) {
    const absDir = join(rootDir, relDir)
    const info = await stat(absDir).catch(() => null)
    if (!info?.isDirectory()) throw new Error(`热更新必需目录不存在：${relDir}`)
    await walkDirectory(absDir, relDir.replace(/\\/g, '/'), collected)
  }
  collected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return collected
}

function writeOctalField(target, offset, length, value) {
  const digits = length - 1
  const text = value.toString(8).padStart(digits, '0').slice(-digits)
  target.write(`${text}\0`, offset, length, 'ascii')
}

function computeHeaderChecksum(header) {
  let sum = 0
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index]
  }
  return sum
}

function buildUstarHeader({ name, mode = 0o644, size = 0, typeflag = '0' }) {
  const header = Buffer.alloc(BLOCK_SIZE, 0)
  const nameBuf = Buffer.from(name, 'utf8')
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100))
  writeOctalField(header, 100, 8, mode)
  writeOctalField(header, 108, 8, 0) // uid
  writeOctalField(header, 116, 8, 0) // gid
  writeOctalField(header, 124, 12, size)
  writeOctalField(header, 136, 12, 0) // mtime = 0 (deterministic)
  header.fill(0x20, 148, 156)
  header.write(typeflag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  const checksum = computeHeaderChecksum(header)
  const chkText = checksum.toString(8).padStart(6, '0')
  header.write(`${chkText}\0 `, 148, 8, 'ascii')
  return header
}

function formatPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let totalLen = bodyBytes + 1
  while (true) {
    const line = `${totalLen}${body}`
    const actualLen = Buffer.byteLength(line, 'utf8')
    if (actualLen === totalLen) return Buffer.from(line, 'utf8')
    totalLen = actualLen
  }
}

function needsPaxPath(posixName) {
  const byteLen = Buffer.byteLength(posixName, 'utf8')
  if (byteLen > 99) return true
  for (let index = 0; index < posixName.length; index += 1) {
    if (posixName.charCodeAt(index) > 0x7f) return true
  }
  return false
}

function normalizeArchiveEntryPath(rawName) {
  const normalized = posix.normalize(String(rawName ?? '').replace(/\\/g, '/'))
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new Error(`非法的归档路径：${rawName}`)
  }
  return normalized
}

function padToBlock(buffer) {
  const remainder = buffer.length % BLOCK_SIZE
  if (remainder === 0) return buffer
  return Buffer.concat([buffer, Buffer.alloc(BLOCK_SIZE - remainder, 0)])
}

/**
 * 将条目列表打包为确定性 `.tar.gz` Buffer。
 *
 * @param {Array<{ name: string, data: Buffer | string, mode?: number }>} entries
 * @returns {Buffer}
 */
export function createTarGz(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('tar.gz 归档不能为空')
  }
  const sorted = entries
    .map((entry) => ({
      name: normalizeArchiveEntryPath(entry.name),
      data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8'),
      mode: Number.isInteger(entry.mode) ? entry.mode : 0o644,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const chunks = []
  for (const entry of sorted) {
    if (needsPaxPath(entry.name)) {
      const paxData = formatPaxRecord('path', entry.name)
      const paxName = `PaxHeaders/${entry.name}`.slice(0, 99)
      chunks.push(buildUstarHeader({ name: paxName, mode: 0o644, size: paxData.length, typeflag: 'x' }))
      chunks.push(padToBlock(paxData))
    }
    chunks.push(
      buildUstarHeader({
        name: entry.name,
        mode: entry.mode,
        size: entry.data.length,
        typeflag: '0',
      }),
    )
    if (entry.data.length > 0) {
      chunks.push(padToBlock(entry.data))
    }
  }
  // USTAR EOF: two 512-byte zero blocks
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0))

  const tarBuffer = Buffer.concat(chunks)
  const gzipped = gzipSync(tarBuffer, { level: 9 })
  // 清零 gzip header 的 MTIME (bytes 4..7) 与 OS (byte 9 = 0x03 Unix)，确保跨平台输出一致。
  if (gzipped.length >= 10) {
    gzipped.writeUInt32LE(0, 4)
    gzipped[9] = 0x03
  }
  return gzipped
}

function isZeroBlock(buffer, offset) {
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    if (buffer[offset + index] !== 0) return false
  }
  return true
}

function readNullTerminatedAscii(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length)
  const zeroIndex = slice.indexOf(0)
  return slice.subarray(0, zeroIndex === -1 ? slice.length : zeroIndex).toString('utf8')
}

function parseOctal(buffer, offset, length) {
  const text = readNullTerminatedAscii(buffer, offset, length).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`非法的 tar 八进制字段：${text}`)
  return Number.parseInt(text, 8)
}

function parsePaxRecords(data) {
  const text = data.toString('utf8')
  const records = {}
  let cursor = 0
  while (cursor < text.length) {
    const spaceIdx = text.indexOf(' ', cursor)
    if (spaceIdx === -1) break
    const len = Number.parseInt(text.slice(cursor, spaceIdx), 10)
    if (!Number.isInteger(len) || len <= 0) break
    const byteStart = Buffer.byteLength(text.slice(0, cursor), 'utf8')
    const lineBuf = data.subarray(byteStart, byteStart + len)
    const line = lineBuf.toString('utf8')
    const eqIdx = line.indexOf('=')
    if (eqIdx !== -1) {
      const key = line.slice(line.indexOf(' ') + 1, eqIdx)
      const val = line.slice(eqIdx + 1).replace(/\n$/, '')
      records[key] = val
    }
    cursor += line.length
  }
  return records
}

function hasControlChar(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < 0x20) return true
  }
  return false
}

/**
 * 校验并安全提取打包条目路径（拒绝路径穿越、绝对路径、控制字符、Windows 盘符）。
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function validateSafeArchiveMemberPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) throw new Error('归档条目路径为空')
  if (hasControlChar(rawPath)) throw new Error('归档条目路径包含控制字符')
  const slashPath = rawPath.replace(/\\/g, '/')
  if (slashPath.startsWith('/') || /^[A-Za-z]:/.test(slashPath)) {
    throw new Error(`禁止绝对路径归档条目：${rawPath}`)
  }
  const parts = slashPath.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (parts.length === 0) throw new Error(`无效归档条目路径：${rawPath}`)
  for (const part of parts) {
    if (part === '..') throw new Error(`禁止路径穿越归档条目：${rawPath}`)
  }
  return parts.join('/')
}

/**
 * 从 `.tar.gz` 字节或文件安全解压到指定空目录。
 *
 * @param {string | Buffer} sourcePathOrBuffer
 * @param {string} destDir
 * @param {{
 *   maxCompressedBytes?: number,
 *   maxExtractedBytes?: number,
 *   maxFiles?: number,
 * }} [options]
 * @returns {Promise<{ files: number, totalBytes: number }>}
 */
export async function extractTarGz(sourcePathOrBuffer, destDir, options = {}) {
  const maxCompressedBytes = options.maxCompressedBytes ?? HOT_BUNDLE_MAX_BYTES
  const maxExtractedBytes = options.maxExtractedBytes ?? HOT_BUNDLE_EXTRACT_MAX_BYTES
  const maxFiles = options.maxFiles ?? HOT_BUNDLE_EXTRACT_MAX_FILES

  const compressed = Buffer.isBuffer(sourcePathOrBuffer)
    ? sourcePathOrBuffer
    : await readFile(sourcePathOrBuffer)
  if (compressed.length === 0 || compressed.length > maxCompressedBytes) {
    throw new Error(`热更新压缩包体积非法或超限：${compressed.length} bytes`)
  }

  const tarBuffer = gunzipSync(compressed, { maxOutputLength: maxExtractedBytes + BLOCK_SIZE * 64 })
  const resolvedDest = resolve(destDir)
  await mkdir(resolvedDest, { recursive: true })

  let offset = 0
  let paxNext = null
  let gnuLongName = null
  let fileCount = 0
  let totalBytes = 0
  const createdDirs = new Set([resolvedDest])

  while (offset + BLOCK_SIZE <= tarBuffer.length) {
    if (isZeroBlock(tarBuffer, offset)) break

    const header = tarBuffer.subarray(offset, offset + BLOCK_SIZE)
    const declaredSum = parseOctal(header, 148, 8)
    const actualSum = computeHeaderChecksum(header)
    if (declaredSum !== actualSum) {
      throw new Error('tar 头部校验和无效，归档可能已损坏')
    }

    const typeByte = header[156]
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const headerSize = parseOctal(header, 124, 12)
    const namePart = readNullTerminatedAscii(header, 0, 100)
    const prefixPart = readNullTerminatedAscii(header, 345, 155)
    const baseName = prefixPart ? `${prefixPart}/${namePart}` : namePart

    offset += BLOCK_SIZE
    const paddedSize = Math.ceil(headerSize / BLOCK_SIZE) * BLOCK_SIZE
    if (offset + paddedSize > tarBuffer.length) {
      throw new Error('tar 归档截断：条目数据不完整')
    }
    const payload = tarBuffer.subarray(offset, offset + headerSize)
    offset += paddedSize

    if (typeflag === 'x') {
      paxNext = parsePaxRecords(payload)
      continue
    }
    if (typeflag === 'g') {
      // 全局 PAX 头：跳过
      continue
    }
    if (typeflag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '')
      continue
    }

    const rawEntryName = paxNext?.path ?? gnuLongName ?? baseName
    const entrySize = paxNext?.size !== undefined ? Number(paxNext.size) : headerSize
    paxNext = null
    gnuLongName = null

    if (!Number.isInteger(entrySize) || entrySize < 0 || entrySize !== headerSize) {
      throw new Error('tar 条目体积不一致')
    }

    if (typeflag === '5') {
      const rel = validateSafeArchiveMemberPath(rawEntryName)
      const targetDir = resolve(resolvedDest, rel)
      if (!targetDir.startsWith(`${resolvedDest}${sep}`)) {
        throw new Error(`目录越出目标目录：${rawEntryName}`)
      }
      if (!createdDirs.has(targetDir)) {
        await mkdir(targetDir, { recursive: true })
        createdDirs.add(targetDir)
      }
      continue
    }

    if (typeflag !== '0') {
      throw new Error(`禁止不安全的 tar 条目类型（type=${typeflag}）：${rawEntryName}`)
    }

    fileCount += 1
    if (fileCount > maxFiles) {
      throw new Error(`热更新归档文件数超过上限（>${maxFiles}）`)
    }
    totalBytes += entrySize
    if (totalBytes > maxExtractedBytes) {
      throw new Error(`热更新解压体积超过上限（>${maxExtractedBytes} bytes）`)
    }

    const rel = validateSafeArchiveMemberPath(rawEntryName)
    const targetFile = resolve(resolvedDest, rel)
    const checkRel = relative(resolvedDest, targetFile)
    if (!checkRel || checkRel.startsWith('..') || isAbsolute(checkRel)) {
      throw new Error(`文件越出目标目录：${rawEntryName}`)
    }
    const parentDir = dirname(targetFile)
    if (!createdDirs.has(parentDir)) {
      await mkdir(parentDir, { recursive: true })
      createdDirs.add(parentDir)
    }
    await writeFile(targetFile, payload)
  }

  return { files: fileCount, totalBytes }
}
