/**
 * Shot Studio 多段视频无损拼接（Phase 2）。
 *
 * 将同一工作区内的 2~20 段视频按顺序通过本机 `ffmpeg` 无损流拷贝拼接成完整 MP4：
 *  - 优先 `-f concat -safe 0 -i list.txt -c copy -movflags +faststart`（毫秒级、零画质损失）；
 *  - 若各段编码/像素格式不一致导致流拷贝失败，自动回退 `libx264 + aac` 兼容重编码；
 *  - 产物通过 `saveJobOutput` 归档为工作区正式视频作品，沿用历史与版本树。
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { saveJobOutput } from './output.js'
import { resolveOutputPath } from './paths.js'
import { probeMp4Size } from './video-api.js'

const execFileAsync = promisify(execFile)

/** 单次最多拼接的分镜段数。 */
export const MAX_CONCAT_CLIPS = 20

/** FFmpeg 执行超时（毫秒）：流拷贝秒级完成，重编码留足 3 分钟。 */
const FFMPEG_TIMEOUT_MS = 180_000

/** FFmpeg concat demuxer 单行转义：统一 POSIX 斜杠并转义单引号。 */
export function escapeConcatPath(filePath) {
  const normalized = String(filePath ?? '').replace(/\\/g, '/')
  return normalized.replace(/'/g, "'\\''")
}

/** 构造 FFmpeg concat demuxer 的 `list.txt` 内容。 */
export function buildConcatListContent(absolutePaths) {
  return (Array.isArray(absolutePaths) ? absolutePaths : [])
    .map((item) => `file '${escapeConcatPath(item)}'`)
    .join('\n')
}

/** 构造 FFmpeg 拼接参数（默认无损流拷贝，支持降级重编码）。 */
export function buildFfmpegConcatArgs(listFile, outputFile, { reencode = false } = {}) {
  if (reencode) {
    return [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listFile,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      outputFile,
    ]
  }
  return [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listFile,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    outputFile,
  ]
}

/** 解析 FFmpeg 可执行文件路径（优先环境变量 `FFMPEG_PATH`）。 */
export function resolveFfmpegBinary() {
  const env = typeof process.env.FFMPEG_PATH === 'string' ? process.env.FFMPEG_PATH.trim() : ''
  return env || 'ffmpeg'
}

function concatError(code, status, message, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra })
}

/**
 * 拼接工作区内的多段视频并归档为新作品。
 *
 * @param {object} ctx 宿主上下文
 * @param {{
 *   paths: string[],
 *   title?: string,
 *   totalDuration?: number,
 *   execFileImpl?: Function,
 *   ffmpegBin?: string,
 * }} input
 */
export async function concatWorkspaceVideos(ctx, input = {}) {
  const rawPaths = Array.isArray(input.paths)
    ? input.paths.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
  if (rawPaths.length < 2) {
    throw concatError('invalid_request', 400, '至少需要 2 段视频才能拼接导出')
  }
  if (rawPaths.length > MAX_CONCAT_CLIPS) {
    throw concatError('invalid_request', 400, `单次最多拼接 ${MAX_CONCAT_CLIPS} 段视频`)
  }

  const resolvedClips = []
  for (const rel of rawPaths) {
    const resolved = await resolveOutputPath(ctx, rel).catch(() => null)
    if (!resolved || !resolved.absolute) {
      throw concatError('not_found', 404, `找不到视频片段：${rel}`)
    }
    if (!/\.(mp4|webm|mov)$/i.test(resolved.absolute)) {
      throw concatError('invalid_request', 400, `不支持的视频格式：${rel}`)
    }
    const info = await stat(resolved.absolute).catch(() => null)
    if (!info || !info.isFile()) {
      throw concatError('not_found', 404, `找不到视频片段：${rel}`)
    }
    resolvedClips.push({ relative: resolved.relative || rel, absolute: resolved.absolute })
  }

  const runExec = typeof input.execFileImpl === 'function' ? input.execFileImpl : execFileAsync
  const ffmpeg = typeof input.ffmpegBin === 'string' && input.ffmpegBin.trim()
    ? input.ffmpegBin.trim()
    : resolveFfmpegBinary()

  const workDir = await mkdtemp(join(tmpdir(), 'aigc-concat-'))
  const listFile = join(workDir, 'list.txt')
  const outputFile = join(workDir, 'merged.mp4')
  const startedAt = Date.now()

  try {
    await writeFile(listFile, `${buildConcatListContent(resolvedClips.map((c) => c.absolute))}\n`, 'utf8')
    let mode = 'copy'
    try {
      await runExec(ffmpeg, buildFfmpegConcatArgs(listFile, outputFile, { reencode: false }), {
        timeout: FFMPEG_TIMEOUT_MS,
        windowsHide: true,
      })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw concatError(
          'ffmpeg_missing',
          503,
          '未检测到本机 FFmpeg，请先安装 ffmpeg 并加入系统 PATH（或配置 FFMPEG_PATH 环境变量）后重试',
        )
      }
      // 流拷贝因编码参数或分辨率差异失败时，自动降级为兼容重编码。
      mode = 'reencode'
      try {
        await runExec(ffmpeg, buildFfmpegConcatArgs(listFile, outputFile, { reencode: true }), {
          timeout: FFMPEG_TIMEOUT_MS,
          windowsHide: true,
        })
      } catch (reencodeError) {
        if (reencodeError?.code === 'ENOENT') {
          throw concatError(
            'ffmpeg_missing',
            503,
            '未检测到本机 FFmpeg，请先安装 ffmpeg 并加入系统 PATH（或配置 FFMPEG_PATH 环境变量）后重试',
          )
        }
        const detail = String(reencodeError?.stderr || reencodeError?.message || '').trim().slice(0, 240)
        throw concatError('ffmpeg_failed', 500, detail ? `FFmpeg 拼接失败：${detail}` : 'FFmpeg 拼接失败')
      }
    }

    const bytes = await readFile(outputFile).catch(() => null)
    if (!bytes || bytes.length === 0) {
      throw concatError('ffmpeg_failed', 500, 'FFmpeg 未生成有效的视频文件')
    }
    const probed = probeMp4Size(bytes)
    const width = probed?.width || 1280
    const height = probed?.height || 720
    const duration = Number.isFinite(Number(input.totalDuration)) && Number(input.totalDuration) > 0
      ? Math.round(Number(input.totalDuration) * 10) / 10
      : null
    const seconds = Math.max(0.1, Math.round(((Date.now() - startedAt) / 1000) * 10) / 10)
    const clipCount = resolvedClips.length
    const title = typeof input.title === 'string' && input.title.trim()
      ? input.title.trim().slice(0, 120)
      : `Shot Strip (${clipCount} clips)`

    const jobId = `concat-${Date.now().toString(36)}`
    const saved = await saveJobOutput(
      ctx,
      {
        id: jobId,
        preset: 'video-concat',
        mediaType: 'video',
        tool: 'concat',
        params: {
          prompt: title,
          width,
          height,
          count: 1,
          duration,
          concatClips: resolvedClips.map((c) => c.relative),
        },
        reference: { path: resolvedClips[0].relative },
      },
      [
        {
          mediaType: 'video',
          ext: 'mp4',
          tempPath: outputFile,
          width,
          height,
          duration,
          seconds,
          seed: null,
        },
      ],
    )
    const image = saved.images[0] || null
    const item = {
      dir: saved.dir,
      createdAt: new Date().toISOString(),
      preset: 'video-concat',
      mediaType: 'video',
      tool: 'concat',
      prompt: title,
      params: {
        prompt: title,
        width,
        height,
        duration,
        concatClips: resolvedClips.map((c) => c.relative),
      },
      sourceImage: resolvedClips[0].relative,
      images: saved.images,
    }
    return {
      ok: true,
      mode,
      clipCount,
      entry: image ? { image, item } : null,
      image,
      item,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
