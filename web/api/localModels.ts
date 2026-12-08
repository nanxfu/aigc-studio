/**
 * 本机端侧模型统一管理的 Host 接口访问层（web/api/localModels.ts）。
 *
 * 路径唯一来源是 shared/contract.js 的 ROUTES；模型元数据单源来自 shared/local-models.js。
 */

import { type ApiFailure, apiUrl, request, resourceFetch, routePath } from '../api.ts'

interface StatusError extends Error {
  status?: number
}

function failureOf(result: Partial<ApiFailure> | null | undefined): ApiFailure {
  const status = result && Number.isFinite(Number(result.status)) ? Number(result.status) : 0
  return {
    ok: false,
    status,
    code: (result && result.code) || (status ? `http_${status}` : 'network'),
    message: (result && result.message) || '',
  }
}

export async function fetchLocalLoraCards() {
  const result = await request(routePath('localGpuLoras'), { method: 'GET' })
  if (!result.ok) return failureOf(result)
  const cards = Array.isArray(result.data?.cards) ? result.data.cards : []
  return { ok: true as const, cards }
}

export async function saveLocalLoraCard(card: Record<string, unknown>) {
  const result = await request(routePath('localGpuLoraCardSave'), {
    method: 'POST',
    body: JSON.stringify(card),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    card: result.data?.card ?? null,
    cards: Array.isArray(result.data?.cards) ? result.data.cards : [],
  }
}

export async function deleteLocalLoraCard(cardId: string) {
  const result = await request(routePath('localGpuLoraCardDelete'), {
    method: 'DELETE',
    body: JSON.stringify({ cardId }),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    removed: result.data?.removed ?? cardId,
    cards: Array.isArray(result.data?.cards) ? result.data.cards : [],
  }
}

export async function importLocalLora(spec: Record<string, unknown>) {
  const result = await request(routePath('localGpuLoraImport'), {
    method: 'POST',
    body: JSON.stringify(spec),
  })
  return result.ok
    ? {
        ok: true as const,
        lora: result.data?.lora,
        cards: Array.isArray(result.data?.cards) ? result.data.cards : null,
      }
    : failureOf(result)
}

export async function importLocalLoraFromUrl(spec: Record<string, unknown>) {
  const result = await request(routePath('localGpuLoraImportUrl'), {
    method: 'POST',
    body: JSON.stringify(spec),
  })
  return result.ok
    ? {
        ok: true as const,
        lora: result.data?.lora,
        cards: Array.isArray(result.data?.cards) ? result.data.cards : null,
      }
    : failureOf(result)
}

export async function fetchLocalLoraDownloads() {
  const result = await request(routePath('localGpuLoraDownload'))
  return result.ok
    ? {
        ok: true as const,
        downloads: Array.isArray(result.data?.downloads) ? result.data.downloads : [],
      }
    : failureOf(result)
}

export async function cancelLocalLoraDownload(id = '') {
  const result = await request(routePath('localGpuLoraDownloadCancel'), {
    method: 'POST',
    body: JSON.stringify(id ? { id } : {}),
  })
  return result.ok
    ? {
        ok: true as const,
        downloads: Array.isArray(result.data?.downloads) ? result.data.downloads : [],
      }
    : failureOf(result)
}

export async function inspectLoraUrl(spec: {
  url: string
  family?: string
  locale?: string
  allowLlm?: boolean
  saveCard?: boolean
}) {
  const result = await request(routePath('localGpuLoraInspect'), {
    method: 'POST',
    body: JSON.stringify(spec),
  })
  return result.ok
    ? {
        ok: true as const,
        inspected: result.data?.inspected,
        cards: Array.isArray(result.data?.cards) ? result.data.cards : null,
      }
    : {
        ...failureOf(result),
        reason:
          result.code === 'lora_checkpoint'
            ? 'checkpoint'
            : result.code === 'lora_wrong_type'
              ? 'not_lora'
              : undefined,
      }
}

export async function fetchLoraRecipes() {
  const result = await request(routePath('loraRecipes'), { method: 'GET' })
  if (!result.ok) return failureOf(result)
  const recipes = Array.isArray(result.data?.recipes) ? result.data.recipes : []
  return { ok: true as const, recipes }
}

export async function saveLoraRecipe(recipe: Record<string, unknown>) {
  const result = await request(routePath('loraRecipeSave'), {
    method: 'POST',
    body: JSON.stringify(recipe),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    recipe: result.data?.recipe ?? null,
    recipes: Array.isArray(result.data?.recipes) ? result.data.recipes : [],
  }
}

export async function deleteLoraRecipe(id: string) {
  const result = await request(routePath('loraRecipeDelete'), {
    method: 'DELETE',
    body: JSON.stringify({ id }),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    removed: result.data?.removed ?? id,
    recipes: Array.isArray(result.data?.recipes) ? result.data.recipes : [],
  }
}

/** 查询全部已登记本机模型、缓存目录与下载状态。 */
export async function fetchLocalModels(options: { signal?: AbortSignal } = {}) {
  const result = await request(routePath('localModels'), {
    method: 'GET',
    signal: options.signal,
  })
  if (!result.ok) return failureOf(result)
  const data = result.data && typeof result.data === 'object' ? result.data : {}
  return {
    ok: true as const,
    dir: typeof data.dir === 'string' ? data.dir : '',
    defaultDir: typeof data.defaultDir === 'string' ? data.defaultDir : '',
    customDir: typeof data.customDir === 'string' ? data.customDir : '',
    overrideDir: typeof data.overrideDir === 'string' ? data.overrideDir : '',
    models: Array.isArray(data.models) ? data.models : [],
  }
}

/** 触发指定模型的后台预下载 + SHA-256 校验。 */
export async function downloadLocalModel(id: string, options: { signal?: AbortSignal } = {}) {
  const result = await request(routePath('localModelDownload'), {
    method: 'POST',
    body: JSON.stringify({ id }),
    signal: options.signal,
  })
  if (!result.ok) return failureOf(result)
  return { ok: true as const, model: result.data?.model ?? null }
}

/** 删除指定模型的本机缓存文件释放磁盘。 */
export async function deleteLocalModel(id: string) {
  const result = await request(routePath('localModelDelete'), {
    method: 'POST',
    body: JSON.stringify({ id }),
  })
  if (!result.ok) return failureOf(result)
  return { ok: true as const, model: result.data?.model ?? null }
}

/** 启用或停用指定本机模型。 */
export async function toggleLocalModel(id: string, enabled: boolean) {
  const result = await request(routePath('localModelToggle'), {
    method: 'POST',
    body: JSON.stringify({ id, enabled: Boolean(enabled) }),
  })
  if (!result.ok) return failureOf(result)
  return { ok: true as const, model: result.data?.model ?? null }
}

/** 修改或清空（传空串恢复默认）自定义本机模型目录。 */
export async function saveLocalModelsDir(dir: string) {
  const result = await request(routePath('localModelsDir'), {
    method: 'POST',
    body: JSON.stringify({ dir: typeof dir === 'string' ? dir : '' }),
  })
  if (!result.ok) return failureOf(result)
  const data = result.data && typeof result.data === 'object' ? result.data : {}
  return {
    ok: true as const,
    dir: typeof data.dir === 'string' ? data.dir : '',
    defaultDir: typeof data.defaultDir === 'string' ? data.defaultDir : '',
    customDir: typeof data.customDir === 'string' ? data.customDir : '',
    overrideDir: typeof data.overrideDir === 'string' ? data.overrideDir : '',
    models: Array.isArray(data.models) ? data.models : [],
  }
}

/** 从本机 Host 读取已校验的模型二进制（未缓存时 Host 会自动按需下载）。 */
export async function fetchLocalModelBytes(
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  const url = `${apiUrl(routePath('localModelFile'))}?id=${encodeURIComponent(id)}`
  const res = await resourceFetch(url, {
    method: 'GET',
    signal: options.signal,
  })
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const json = (await res.json()) as { error?: { message?: string } }
      if (json?.error?.message) message = json.error.message
    } catch {}
    const error: StatusError = new Error(message)
    error.status = res.status
    throw error
  }
  return new Uint8Array(await res.arrayBuffer())
}

/** 查询本机只读硬件探测结果与天梯算力评估。 */
export async function fetchLocalHardware({ refresh = false }: { refresh?: boolean } = {}) {
  const path = refresh
    ? `${routePath('localModelsHardware')}?refresh=1`
    : routePath('localModelsHardware')
  const result = await request(path, { method: 'GET' })
  if (!result.ok) return failureOf(result)
  const hardware =
    result.data?.hardware && typeof result.data.hardware === 'object' ? result.data.hardware : null
  return { ok: true as const, hardware }
}

/** 读取本机 GPU 配置（local-gpu.json + 环境变量合并视图）。 */
export async function fetchLocalGpuConfig() {
  const result = await request(routePath('localGpuConfig'), { method: 'GET' })
  if (!result.ok) return failureOf(result)
  const config =
    result.data?.config && typeof result.data.config === 'object' ? result.data.config : null
  return { ok: true as const, config }
}

/** 保存本机 GPU 配置到 `<userData>/local-gpu.json`。 */
export async function saveLocalGpuConfig(patch: Record<string, unknown>) {
  const result = await request(routePath('localGpuConfigSave'), {
    method: 'POST',
    body: JSON.stringify(patch && typeof patch === 'object' ? patch : {}),
  })
  if (!result.ok) return failureOf(result)
  const config =
    result.data?.config && typeof result.data.config === 'object' ? result.data.config : null
  return { ok: true as const, config }
}

/** 探测本机 GPU 设备、sd-server 与模型文件状态（不启动长驻进程）。 */
export async function probeLocalGpuConfig(draft: Record<string, unknown> = {}) {
  const result = await request(routePath('localGpuProbe'), {
    method: 'POST',
    body: JSON.stringify(draft && typeof draft === 'object' ? draft : {}),
  })
  if (!result.ok) return failureOf(result)
  const probe =
    result.data?.probe && typeof result.data.probe === 'object' ? result.data.probe : null
  return { ok: true as const, probe }
}

export async function fetchLocalGpuSetup(presetId = '', variantId = '') {
  const base = routePath('localGpuSetup')
  const path = presetId
    ? `${base}?presetId=${encodeURIComponent(presetId)}${variantId ? `&variantId=${encodeURIComponent(variantId)}` : ''}`
    : base
  const result = await request(path, { method: 'GET' })
  if (!result.ok) return failureOf(result)
  return {
    ok: result.data?.ok !== false,
    setup: result.data?.setup ?? null,
    message: result.data?.message || '',
  }
}

export async function controlLocalGpuSetup(action: string, presetId = '', variantId = '') {
  const result = await request(routePath('localGpuSetupAction'), {
    method: 'POST',
    body: JSON.stringify({
      action,
      ...(presetId ? { presetId } : {}),
      ...(variantId ? { variantId } : {}),
    }),
  })
  if (!result.ok) {
    const failure = failureOf(result)
    return {
      ...failure,
      setup: null,
      message: result.message || failure.message,
    }
  }
  return {
    ok: result.data?.ok !== false,
    setup: result.data?.setup ?? null,
    message: result.data?.message || '',
  }
}

/** 删除本机已下载的生图模型/精度变体（共享文件由后端按引用保护）。 */
export async function deleteLocalGpuModel(presetId: string, variantId = '') {
  const result = await request(routePath('localGpuModelDelete'), {
    method: 'POST',
    body: JSON.stringify({
      presetId: typeof presetId === 'string' ? presetId : '',
      ...(variantId ? { variantId } : {}),
    }),
  })
  if (!result.ok) return failureOf(result)
  return {
    ok: true as const,
    key: result.data?.key || '',
    removedFiles: Array.isArray(result.data?.removedFiles) ? result.data.removedFiles : [],
    setup: result.data?.setup ?? null,
    config: result.data?.config ?? null,
  }
}
