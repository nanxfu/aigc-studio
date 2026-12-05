import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeFileAtomicSync } from '../fs-atomic.js'
import { TERMINAL_STATUS } from './scheduler.js'

// Snapshots contain request data only, never live controllers, session secrets or previews.
const JOB_FIELDS = ['id', 'status', 'stage', 'tool', 'mediaType', 'presetId', 'provider', 'creationProvider',
  'variantId', 'precision', 'downloadGb', 'quantizationScheme', 'runtimePlan', 'params', 'reference',
  'references', 'control', 'saveTo', 'modelId', 'source', 'autoStart', 'execution', 'workshopModel',
  'workshopSteps', 'workshopOptions', 'mesh3d', 'createdAt', 'startedAt', 'finishedAt', 'seconds',
  'output', 'error', 'priority', 'retryOf', 'attempt', 'maxAttempts', 'groupId', 'groupLabel',
  'dependsOn', 'inputBinding', 'upstreamError', 'requestSnapshot',
  'mesh3dModel', 'mesh3dTargetFaces', 'mesh3dTexture']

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
  }

  load() {
    try {
      if (!existsSync(this.file)) return null
      const state = JSON.parse(readFileSync(this.file, 'utf8'))
      if (state.version !== 1 || !Array.isArray(state.jobs)) throw new Error('Invalid queue snapshot')
      // Never resolve arbitrary paths from a snapshot, even within the workspace.
      return JSON.parse(JSON.stringify(state), (_key, value) => {
        if (!value || typeof value !== 'object' || !value.queueBlob) return value
        if (!/^j_[a-f0-9]+\.[a-f0-9]+\.bin$/.test(value.queueBlob)) throw new Error('Invalid queue blob')
        return readFileSync(join(this.blobs, value.queueBlob)).toString('base64')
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
      mkdirSync(this.blobs, { recursive: true })
      const used = new Set()
      const jobs = snapshot.jobs.map(job => {
        const terminal = TERMINAL_STATUS.has(job.status)
        let index = 0
        const data = Object.fromEntries(JOB_FIELDS.filter(key => job[key] !== undefined).map(key => [key, job[key]]))
        return JSON.parse(JSON.stringify(data, (key, value) => {
          if (['imageB64', 'maskB64', 'image', 'mask', 'image_b64'].includes(key) && typeof value === 'string' && value.length) {
            if (terminal) return null
            const name = `${job.id}.${(index++).toString(16)}.bin`
            used.add(name)
            if (!existsSync(join(this.blobs, name))) writeFileSync(join(this.blobs, name), Buffer.from(value.replace(/^data:[^,]+,/, ''), 'base64'), { mode: 0o600 })
            return { queueBlob: name }
          }
          return value
        }))
      })
      // QueueControls.flush() is synchronous by contract (dispose must persist before returning),
      // so use fs-atomic's sync variant of the same unique-temp + Windows-retry implementation.
      writeFileAtomicSync(
        this.file,
        JSON.stringify({ version: 1, pending: snapshot.pending, paused: snapshot.paused, affinityBatching: snapshot.affinityBatching, jobs }),
        {
          ensureDir: true,
          fileMode: 0o600,
          cleanStale: true,
          tempPrefix: `${basename(this.file)}.tmp-`,
          encoding: 'utf8',
        },
      )
      for (const name of readdirSync(this.blobs)) {
        if (/^j_[a-f0-9]+\.[a-f0-9]+\.bin$/.test(name) && !used.has(name)) unlinkSync(join(this.blobs, name))
      }
    } catch (error) { this.onError(error) }
  }
}
