/**
 * 无人值守自检（CI / 安装包验收）。
 *
 * 从 `main.mjs` 抽出；主进程只负责创建 runner、把窗口加载事件接进来。
 * 所有副作用通过注入回调完成，保持与原实现相同的 stdout 结果、截图文件和退出语义。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'

function normalizeSmokePath(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const trimmed = value.trim()
  return isAbsolute(trimmed) ? trimmed : resolvePath(process.cwd(), trimmed)
}

function readPositiveInt(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/**
 * @param {object} options
 * @param {NodeJS.ProcessEnv} options.env
 * @param {() => Electron.BrowserWindow | null} options.getMainWindow
 * @param {() => void} options.requestQuit 走正常退出流程
 * @param {() => Promise<void>} options.cleanup 有界子进程清理
 * @param {() => void} options.exitWithFailure 清理完后以非零码退出
 * @param {(reason: string) => void} options.onFailure 失败时同步置位退出状态
 * @param {object} options.logger
 */
export function createSmokeRunner(options) {
  const {
    env = process.env,
    getMainWindow,
    requestQuit,
    cleanup,
    exitWithFailure,
    onFailure,
    logger,
  } = options

  const capturePath = normalizeSmokePath(env.AIGC_STUDIO_SMOKE_CAPTURE)
  const enabled = Boolean(capturePath)
  const timeoutMs = readPositiveInt(env.AIGC_STUDIO_SMOKE_TIMEOUT_MS, 60_000)
  const requireImage = /^(1|true|yes|on)$/i.test(String(env.AIGC_STUDIO_SMOKE_REQUIRE_IMAGE ?? '').trim())
  /** 页面 did-finish-load 后等待多久再截图：覆盖首轮 /api/state 轮询与服务注入完成。 */
  const settleMs = 2_500
  /**
   * 单轮等待产物图解码的上限。冷启动 runner 上首轮 /api/file 可能晚于 settleMs 才返回，
   * 4s 会让「图还在下载」被误判成「图坏了」；这里放宽到 10s，并配合多轮重试。
   */
  const imageWaitMs = readPositiveInt(env.AIGC_STUDIO_SMOKE_IMAGE_TIMEOUT_MS, 10_000)
  /** 首轮判定「有图但没解码成功」时的重试次数（不算真正失败）。 */
  const captureRetries = readPositiveInt(env.AIGC_STUDIO_SMOKE_CAPTURE_RETRIES, 3)
  /** 重试前的等待时间：让首轮 /api/file 请求有机会完成。 */
  const retryDelayMs = readPositiveInt(env.AIGC_STUDIO_SMOKE_RETRY_DELAY_MS, 1_500)

  let finished = false
  let timer = null
  let settleTimer = null
  let retryTimer = null

  function emit(prefix, payload) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    try {
      process.stdout.write(`${prefix} ${text}\n`)
    } catch {
      // 无 stdout（GUI 进程）时忽略：日志文件里仍有关键过程记录。
    }
  }

  function writeResultFile(payload) {
    if (!capturePath) return
    try {
      writeFileSync(`${capturePath}.json`, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } catch (error) {
      logger.warn(`写自检结果文件失败：${error?.message ?? error}`)
    }
  }

  function clearTimers() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  /** 只清重试 / 首帧定时器，保留全局 timeout watchdog（重试不应让总超时失效）。 */
  function clearRetryTimers() {
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  async function fail(reason) {
    if (finished) return
    finished = true
    clearTimers()
    logger.error(`自检失败：${reason}`)
    emit('SMOKE_FAIL', String(reason))
    writeResultFile({ ok: false, reason: String(reason) })
    onFailure?.(String(reason))
    try {
      await cleanup()
    } catch (error) {
      logger.warn(`自检失败后清理本地服务出错：${error?.message ?? error}`)
    }
    exitWithFailure?.()
  }

  async function collectDiagnostics(win) {
    const script = `(async () => {
      const root = document.getElementById('root')
      const bridge = window.aigcStudio
      const boot = bridge && bridge.bootstrap && typeof bridge.bootstrap === 'object' ? bridge.bootstrap : null
      const bodyText = document.body && document.body.innerText ? document.body.innerText.trim() : ''
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      // 等产物图加载结束：complete=false 或 naturalWidth=0 都说明资源还没成功解码。
      // 明确等 /api/file 图，而不是等全部 document.images（图标等无关资源会拖长时间）。
      const isApiFile = (img) => String(img.currentSrc || img.src || '').includes('/api/file')
      const deadline = Date.now() + ${imageWaitMs}
      while (Date.now() < deadline) {
        const list = Array.from(document.images).filter(isApiFile)
        if (list.length > 0 && list.every((img) => img.complete && img.naturalWidth > 0)) break
        await sleep(100)
      }
      const images = Array.from(document.images).map((img) => ({
        src: String(img.currentSrc || img.src || '').slice(0, 300),
        complete: img.complete === true,
        naturalWidth: img.naturalWidth || 0,
        naturalHeight: img.naturalHeight || 0
      }))
      // 只把「经 /api/file 交付的产物图」当失败判据；图标/头像等非接口资源不计。
      const apiImages = images.filter((image) => image.src.includes('/api/file'))
      const broken = apiImages.filter((image) => image.complete === true && image.naturalWidth === 0)
      const probe = async (path) => {
        const controller = new AbortController()
        const probeTimer = setTimeout(() => controller.abort(), 4000)
        const headers = { accept: 'application/json' }
        if (boot && typeof boot.authToken === 'string' && boot.authToken) {
          headers.authorization = 'Bearer ' + boot.authToken
        }
        try {
          const response = await fetch(path, { headers, signal: controller.signal, cache: 'no-store' })
          return { status: response.status, ok: response.ok }
        } catch (error) {
          return { error: String((error && error.message) || error) }
        } finally {
          clearTimeout(probeTimer)
        }
      }
      return {
        readyState: document.readyState,
        rootChildren: root ? root.childElementCount : -1,
        rootHtmlLength: root ? root.innerHTML.length : -1,
        bodyTextLength: bodyText.length,
        bodyTextSample: bodyText.slice(0, 160),
        hasInjectedBootstrap: Boolean(window.__AIGC_STUDIO__),
        hasDesktopBridge: Boolean(bridge),
        desktopApiBaseUrl: boot && typeof boot.apiBaseUrl === 'string' ? boot.apiBaseUrl : null,
        desktopTokenLength: boot && typeof boot.authToken === 'string' ? boot.authToken.length : 0,
        imageTotal: images.length,
        imageCount: apiImages.length,
        imagesLoaded: apiImages.filter((image) => image.complete && image.naturalWidth > 0).length,
        imageFailures: broken.length,
        imageFailureDetails: broken.slice(0, 3).map((image) => image.src),
        imageSamples: apiImages.slice(0, 3).map((image) => ({
          src: image.src,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight
        })),
        apiProbe: await probe('/api/app-settings'),
        stateProbe: await probe('/api/state')
      }
    })()`
    try {
      return await win.webContents.executeJavaScript(script, true)
    } catch (error) {
      return { error: String(error?.message ?? error) }
    }
  }

  async function capture(win = getMainWindow?.(), attempt = 1) {
    if (finished) return
    try {
      if (!win || win.isDestroyed()) throw new Error('窗口已销毁')
      const diagnostics = await collectDiagnostics(win)
      logger.info(`SMOKE_DIAG ${JSON.stringify(diagnostics)}`)
      // 图片校验：/api/file 的图必须真正解码成功。空工作区自然没有图，因此只有「有图工作区」会命中断言。
      const imageCount = Number(diagnostics.imageCount) || 0
      const imagesLoaded = Number(diagnostics.imagesLoaded) || 0
      const imageFailures = Number(diagnostics.imageFailures) || 0
      if (imageFailures > 0) {
        throw new Error(`image-failed count=${imageFailures} ${(diagnostics.imageFailureDetails || []).join(' | ')}`)
      }
      if (requireImage && (imageCount === 0 || imagesLoaded === 0)) {
        // 有图但还没解码成功，优先当作「慢」而不是「坏」：清掉已定的截图定时器后重试。
        // 真正坏掉的图会走上面的 imageFailures 分支，不会被重试掩盖。
        if (attempt < captureRetries) {
          logger.warn(`图片尚未解码（第 ${attempt} 次，count=${imageCount} loaded=${imagesLoaded}），${retryDelayMs}ms 后重试`)
          clearRetryTimers()
          retryTimer = setTimeout(() => {
            retryTimer = null
            void capture(win, attempt + 1)
          }, retryDelayMs)
          return
        }
        throw new Error(`no-image-loaded imageCount=${imageCount} loaded=${imagesLoaded}`)
      }
      const image = await win.webContents.capturePage()
      const png = image.toPNG()
      if (!png || png.length === 0) throw new Error('capturePage 返回空图片')
      mkdirSync(dirname(capturePath), { recursive: true })
      writeFileSync(capturePath, png)
      finished = true
      clearTimers()
      const payload = {
        url: win.webContents.getURL(),
        title: win.webContents.getTitle() || win.getTitle() || '',
        capturePath,
        imageCount,
        imagesLoaded,
      }
      logger.info(`自检截图完成 bytes=${png.length} url=${payload.url} title=${payload.title} images=${imagesLoaded}/${imageCount}`)
      emit('SMOKE_OK', payload)
      // portable / GUI 包装进程不会把子进程 stdout 转发出来，落一份结果文件给安装包验收读。
      writeResultFile({ ok: true, ...payload, diagnostics })
      requestQuit?.('自检完成')
    } catch (error) {
      void fail(`capture-failed ${error?.message ?? error}`)
    }
  }

  function start() {
    if (!enabled) return
    logger.info(`自检模式已启用：截图=${capturePath} 超时=${timeoutMs}ms`)
    timer = setTimeout(() => {
      void fail(`timeout ${timeoutMs}ms`)
    }, timeoutMs)
    timer.unref?.()
  }

  function onWindowLoaded(win = getMainWindow?.()) {
    if (!enabled || finished) return
    if (settleTimer) clearTimeout(settleTimer)
    // 等首轮 /api/state 轮询与页面渲染稳定后再截图。
    settleTimer = setTimeout(() => {
      settleTimer = null
      void capture(win)
    }, settleMs)
    settleTimer.unref?.()
  }

  return {
    enabled,
    capturePath,
    timeoutMs,
    requireImage,
    settleMs,
    start,
    onWindowLoaded,
    capture,
    fail,
    isFinished: () => finished,
  }
}
