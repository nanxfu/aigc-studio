/** 每个 assignment 独立留存清理责任；不与其它 provider 的单条 pending-cleanup 相互覆盖。 */
import { readdir, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { META_DIR, workspaceRoot } from '../paths.js'
import { writeFileAtomicSync } from '../fs-atomic.js'

function directory(ctx) { return join(workspaceRoot(ctx), META_DIR, 'colab-assignments') }
function pathFor(ctx, endpoint) {
  return join(directory(ctx), `${createHash('sha256').update(endpoint).digest('hex')}.json`)
}

export function rememberAssignment(ctx, handle, { cleanup = false } = {}) {
  if (!handle?.assignmentEndpoint) return false
  let previous = null
  try { previous = JSON.parse(readFileSync(pathFor(ctx, handle.assignmentEndpoint), 'utf8')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const record = {
    version: 1, endpoint: handle.assignmentEndpoint, kernelId: handle.kernelId ?? null,
    accountId: handle.accountId ?? previous?.accountId ?? null,
    cleanup: cleanup || previous?.cleanup === true, savedAt: new Date().toISOString(),
  }
  writeFileAtomicSync(pathFor(ctx, record.endpoint), `${JSON.stringify(record)}\n`, { dirMode: 0o700, fileMode: 0o600 })
  return true
}

export function rememberAssignmentRequest(ctx, { requestId, accelerator, highRam, accountId }) {
  const record = { version: 1, requestId, accelerator, highRam, accountId, cleanup: true, savedAt: new Date().toISOString() }
  writeFileAtomicSync(pathFor(ctx, requestId), `${JSON.stringify(record)}\n`, { dirMode: 0o700, fileMode: 0o600 })
}

export async function forgetAssignment(ctx, endpoint) {
  await rm(pathFor(ctx, endpoint), { force: true })
}

export async function recordedAssignments(ctx) {
  const files = await readdir(directory(ctx)).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const records = []
  for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    // 损坏文件不能静默丢弃并继续分配新 VM。
    let record
    try { record = JSON.parse(readFileSync(join(directory(ctx), file), 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') continue // 并发释放已确认并删除。
      throw error
    }
    const identity = record.endpoint || record.requestId
    if (record.version !== 1 || typeof identity !== 'string' || !identity
      || pathFor(ctx, identity) !== join(directory(ctx), file)) throw new Error('Colab 实例记录损坏，请检查实例管理')
    records.push(record)
  }
  return records
}
