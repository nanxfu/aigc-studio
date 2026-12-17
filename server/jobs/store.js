import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeFileAtomicSync } from '../fs-atomic.js'
import { TERMINAL_STATUS } from './scheduler.js'

// Snapshots contain request data only, never live controllers, session secrets or previews.
const JOB_FIELDS = ['id', 'status', 'stage', 'tool', 'mediaType', 'presetId', 'provider', 'creationProvider',
  'variantId', 'precision', 'downloadGb', 'quantizationScheme', 'runtimePlan', 'params', 'reference',
  'references', 'control', 'saveTo', 'modelId', 'source', 'autoStart', 'execution', 'workshopModel',
  'workshopSteps', 'workshopOptions', 'mesh3d', 'spatial3dgsModel', 'spatial3dgsFormat', 'spatial3dgsPrecision', 'createdAt', 'startedAt', 'finishedAt', 'seconds',
  'output', 'error', 'priority', 'retryOf', 'attempt', 'maxAttempts', 'groupId', 'groupLabel',
  'dependsOn', 'inputBinding', 'upstreamError', 'requestSnapshot', 'retryKept',
  'mesh3dModel', 'mesh3dTargetFaces', 'mesh3dTexture', 'vastSelection', 'saladSelection']

const BLOB_KEYS = new Set(['imageB64', 'maskB64', 'image', 'mask', 'image_b64'])
const RAW_B64_KEYS = new Set(['imageB64', 'maskB64', 'image_b64'])
const DATA_URL_PREFIX_RE = /^data:[^,;]+;base64,/i
const BLOB_NAME_RE = /^j_[a-f0-9]+\.[a-f0-9]+\.bin$/

function parseBlobString(key, value) {
  if (!BLOB_KEYS.has(key) || typeof value !== 'string' || value.length === 0) return null
  const prefixMatch = DATA_URL_PREFIX_RE.exec(value)
  if (prefixMatch) {
    return { dataPrefix: prefixMatch[0], base64: value.slice(prefixMatch[0].length) }
  }
  if (RAW_B64_KEYS.has(key)) {
    return { dataPrefix: '', base64: value }
  }
  // `image` / `mask` 可能是相对文件路径（如 outputs/a.png），仅在明显为 base64 载荷时才剥离落盘。
  if (value.length >= 64 && !/[\\/\s]/.test(value) && /^[A-Za-z0-9+/=]+$/.test(value)) {
    return { dataPrefix: '', base64: value }
  }
  return null
}

/** 单遍浅拷贝并剥离二进制字段：消灭 JSON.parse(JSON.stringify(...)) 往返深拷贝。 */
function stripValueForPersist(value, ctx) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    let mutated = false
    const copy = new Array(value.length)
    for (let i = 0; i < value.length; i += 1) {
      const orig = value[i]
      const next = stripValueForPersist(orig, ctx)
      copy[i] = next
      if (next !== orig) mutated = true
    }
    return mutated ? copy : value
  }
  let out = null
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const orig = value[key]
    let next = orig
    const blobSpec = parseBlobString(key, orig)
    if (blobSpec) {
      if (ctx.terminal) {
        next = null
      } else {
        const name = `${ctx.jobId}.${(ctx.index++).toString(16)}.bin`
        ctx.used.add(name)
        if (!ctx.knownBlobs.has(name)) {
          const full = join(ctx.blobsDir, name)
          if (!existsSync(full)) {
            writeFileSync(full, Buffer.from(blobSpec.base64, 'base64'), { mode: 0o600 })
          }
          ctx.knownBlobs.add(name)
        }
        next = blobSpec.dataPrefix ? { queueBlob: name, dataPrefix: blobSpec.dataPrefix } : { queueBlob: name }
      }
    } else if (orig !== null && typeof orig === 'object') {
      next = stripValueForPersist(orig, ctx)
    }
    if (next !== orig && out === null) {
      out = {}
      for (let j = 0; j < i; j += 1) out[keys[j]] = value[keys[j]]
    }
    if (out !== null) out[key] = next
  }
  return out !== null ? out : value
}

export class QueueStore {
  constructor(root, onError = () => {}) {
    // Keep reading/writing the legacy `.aigc` location. Moving queue recovery to META_DIR
    // (`.aigc-studio`) is a separate data migration; changing it here would strand snapshots
    // created by every existing installation.
    this.directory = join(root, '.aigc')
    this.blobs = join(this.directory, 'queue-blobs')
    this.file = join(this.directory, 'queue-state.json')
    this.onError = onError
    this.timer = null
    this.blobsDirReady = false
    this.knownBlobs = new Set()
    this.lastBlobCount = -1
  }

  load() {
    try {
      if (!existsSync(this.file)) return null
      const state = JSON.parse(readFileSync(this.file, 'utf8'))
      if (state.version !== 1 || !Array.isArray(state.jobs)) throw new Error('Invalid queue snapshot')
      // Never resolve arbitrary paths from a snapshot, even within the workspace.
      return JSON.parse(JSON.stringify(state), (_key, value) => {
        if (!value || typeof value !== 'object' || !value.queueBlob) return value
        if (!BLOB_NAME_RE.test(value.queueBlob)) throw new Error('Invalid queue blob')
        const rawBase64 = readFileSync(join(this.blobs, value.queueBlob)).toString('base64')
        const prefix = typeof value.dataPrefix === 'string' && DATA_URL_PREFIX_RE.test(value.dataPrefix)
          ? value.dataPrefix
          : ''
        return `${prefix}${rawBase64}`
      })
    } catch (error) { this.onError(error); return null }
  }

  schedule(snapshot) {
    this.snapshot = snapshot
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = null; this.flush() }, 200)
    this.timer.unref?.()
  }

  flush(snapshot = this.snapshot) {
    clearTimeout(this.timer)
    this.timer = null
    if (!snapshot) return
    try {
      if (!this.blobsDirReady) {
        mkdirSync(this.blobs, { recursive: true })
        this.blobsDirReady = true
      }
      const used = new Set()
      const rawJobs = snapshot.jobs
      const jobs = new Array(rawJobs.length)
      const ctx = { jobId: '', terminal: false, index: 0, used, blobsDir: this.blobs, knownBlobs: this.knownBlobs }
      for (let i = 0; i < rawJobs.length; i += 1) {
        const job = rawJobs[i]
        ctx.jobId = job.id
        ctx.terminal = TERMINAL_STATUS.has(job.status)
        ctx.index = 0
        const record = {}
        for (let f = 0; f < JOB_FIELDS.length; f += 1) {
          const key = JOB_FIELDS[f]
          const val = job[key]
          if (val !== undefined) {
            record[key] = val !== null && typeof val === 'object' ? stripValueForPersist(val, ctx) : val
          }
        }
        jobs[i] = record
      }
      // QueueControls.flush() is synchronous by contract (dispose must persist before returning),
      // so use fs-atomic's sync variant of the same unique-temp + Windows-retry implementation.
      writeFileAtomicSync(
        this.file,
        JSON.stringify({
          version: 1,
          pending: snapshot.pending,
          paused: snapshot.paused,
          manualPaused: Boolean(snapshot.manualPaused),
          affinityBatching: snapshot.affinityBatching,
          jobs,
        }),
        {
          ensureDir: false,
          fileMode: 0o600,
          cleanStale: this.lastBlobCount === -1,
          tempPrefix: `${basename(this.file)}.tmp-`,
          encoding: 'utf8',
        },
      )
      // 仅在首次刷盘或活跃 blob 数量缩减（有任务终止/清理）时扫描 queue-blobs 目录回收孤儿文件
      if (this.lastBlobCount === -1 || used.size < this.lastBlobCount || this.knownBlobs.size > used.size) {
        for (const name of readdirSync(this.blobs)) {
          if (BLOB_NAME_RE.test(name) && !used.has(name)) {
            unlinkSync(join(this.blobs, name))
            this.knownBlobs.delete(name)
          }
        }
      }
      this.lastBlobCount = used.size
    } catch (error) { this.onError(error) }
  }
}
