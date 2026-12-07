/**
 * JobQueue retention responsibilities.
 *
 * Extracted from queue.js; every function receives the queue instance explicitly.
 */

import { randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LIMITS, MESH3D, OUTPAINT, OUTPAINT_ENGINE, PROVIDER_IDS, TIMEOUTS, UPSCALE, WORKSHOP } from '../../shared/contract.js'
import { applyLoraTriggerPrompt, styleLoraCompatibility } from '../../shared/game-styles.js'
import { cloudPresetOfConfig, imageApiVendorOf, parseCloudPresetId } from '../../shared/image-providers.js'
import { localGpuAssetOf } from '../../shared/local-gpu-assets.js'
import { generationPreviewOf } from '../../shared/generation-preview.js'
import {
  workshopCloudProvider,
  workshopComputeProfileOf,
} from '../../shared/workshop-compute.js'
import { presetProvidersOf, promptMaxCharsOf } from '../../shared/models-guide.js'
import { FULL_VARIANT_ID, resolveVariant, validateVariantSampling } from '../../shared/variants.js'
import { generateCloudImage } from '../image-api.js'
import { createLogger } from '../log.js'
import { saveJobOutput } from '../output.js'
import { normalizeSaveTo, resolveOutputPath, workspaceRoot } from '../paths.js'
import { QueueControls } from './controls.js'
import { LANE_CONCURRENCY, TERMINAL_STATUS, laneOf, pickNext, isTransientError } from './scheduler.js'
import { presetById } from '../presets.js'
import { resolveHostRuntimePlan, runtimePlanIdentity, runtimePlanRequestOf } from '../runtime-plans.js'
import { isCloudApiProvider, providerMetaOf } from '../providers/index.js'
import { logText } from '../redact.js'
import { downloadArtifact, openEvents, submitGenerate, waitForJob } from '../remote.js'
import { generateCloudVideo as requestCloudVideo, nominalVideoSize, pickVideoRatio } from '../video-api.js'
import { JobCancelled, describeJobError, errorKind, isCancellation, isoNow } from './errors.js'
import { resolveReferenceImagesPayload, resolveReferencePayload } from './reference-loader.js'
import {
  WORKSHOP_TOOLS,
  clampInt,
  clampNumber,
  normalizeDimension,
  normalizeLoraRequest,
  normalizeMesh3dRequest,
  normalizeReference,
  normalizeReferences,
  normalizeTool,
  normalizeUpscaleRequest,
  normalizeWorkshopOp,
} from './validator.js'
import { STARTING_SESSION_STATES, sessionStateOf } from './protocol.js'


export function trim(queue) {
  while (queue.jobs.length > LIMITS.queue.maxKept) {
    const depended = new Set(
      queue.jobs
        .filter((job) => !TERMINAL_STATUS.has(job.status) || job.status === 'failed')
        .flatMap((job) => job.dependsOn ?? []),
    )
    const index = queue.jobs.findIndex(job => TERMINAL_STATUS.has(job.status) && !depended.has(job.id)
      && ![...queue.runningByLane.values()].some(active => active.has(job)))
    if (index === -1) return
    queue.jobs.splice(index, 1)
  }
}


export function dropFromPending(queue, job) {
  const index = queue.pending.indexOf(job)
  if (index >= 0) queue.pending.splice(index, 1)
}


export function releaseAutoStartedSession(queue) {
  if (queue.disposed || queue.runningByLane.get('remote-gpu').size || queue.pending.some(job => laneOf(job) === 'remote-gpu')) return
  if (!queue.session || queue.session.startedByJob !== true) return
  if (!STARTING_SESSION_STATES.has(sessionStateOf(queue.session))) return
  if (typeof queue.session.abandonActiveSession !== 'function') return

  queue.log.info('session_abandon_from_cancel reason=job_cancelled')
  let pending
  try {
    pending = Promise.resolve(queue.session.abandonActiveSession('job_cancelled'))
  } catch (error) {
    queue.log.warn(`session_abandon_from_cancel_failed message=${logText(error?.message ?? error)}`)
    return
  }
  const tracked = pending
    .catch((error) => {
      queue.log.warn(`session_abandon_from_cancel_failed message=${logText(error?.message ?? error)}`)
    })
    .finally(() => {
      if (queue.releasingAutoSession === tracked) queue.releasingAutoSession = null
    })
  queue.releasingAutoSession = tracked
}


export async function cleanupArtifacts(queue, job) {
  await rm(queue.artifactDirOf(job), { recursive: true, force: true }).catch(() => {})
}
