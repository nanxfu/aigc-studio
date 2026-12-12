/** 本地垫图只经 Query 导入落盘，成功后交给舞台工具；不占用主表单参考槽。 */
import React from 'react'
import { IMPORT } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import {
  importFileErrorOf,
  importMaxMiB,
  importMimeOf,
  importPrecheckOf,
} from '../../logic/import.js'
import { type ImportedEntry, useImportImageMutation } from '../../query/useImportMutations.ts'
import { dataUrlBytesOf, readFileAsDataUrl, transcodeWebpDataUrl } from '../imageFile.js'

interface Img2imgImportInput {
  t: (key: string) => string
  showToast: (text: string) => void
  onImported: (entry: ImportedEntry) => boolean | undefined
}

export function useImg2imgImport({ t, showToast, onImported }: Img2imgImportInput) {
  const mutation = useImportImageMutation()
  // 包含文件读取 / 转码阶段的本地交互状态；请求状态仍由 Query 管理。
  const [busy, setBusy] = React.useState(false)
  const busyRef = React.useRef(false)
  const aliveRef = React.useRef(true)
  const callbacksRef = React.useRef({ t, showToast, onImported })
  callbacksRef.current = { t, showToast, onImported }
  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  function toast(key: string, params?: Record<string, unknown> | null) {
    if (!aliveRef.current) return
    const callbacks = callbacksRef.current
    callbacks.showToast(formatText(callbacks.t(key), params))
  }

  async function uploadFiles(files: File[]) {
    // 一次操作只绑定一张底图；拖入多图时取第一张可识别图片。
    const file = files.find((candidate) => importMimeOf(candidate)) || files[0]
    if (!file || busyRef.current) return false
    const fileError = importFileErrorOf(file)
    if (fileError) {
      toast(fileError, fileError === 'studio.import.tooLarge' ? { size: importMaxMiB() } : null)
      return false
    }
    busyRef.current = true
    setBusy(true)
    try {
      const dataUrl = await readFileAsDataUrl(file)
      if (!aliveRef.current) return false
      const precheck = importPrecheckOf({ file, dataUrl })
      if (!precheck.ok) {
        toast(precheck.errorKey, precheck.params)
        return false
      }
      const data =
        precheck.mime === 'image/webp'
          ? await transcodeWebpDataUrl(precheck.dataUrl, { maxBytes: IMPORT.maxBytes })
          : precheck.dataUrl
      if (!aliveRef.current) return false
      if (dataUrlBytesOf(data) > IMPORT.maxBytes) {
        toast('studio.import.tooLarge', { size: importMaxMiB() })
        return false
      }
      const entry = await mutation.mutateAsync({ data, name: precheck.name || undefined })
      if (!aliveRef.current) return false
      return callbacksRef.current.onImported(entry) === true
    } catch {
      toast('studio.import.failed')
      return false
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  return { busy, uploadFiles }
}
