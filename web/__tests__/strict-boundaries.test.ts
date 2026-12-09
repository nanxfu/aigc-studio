import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * 核心编排文件不得退回 `as any`：它们已经是 Strict TS，类型漏洞会直接
 * 让上下文值、宿主状态与生成请求体失去约束。
 */
const GUARDED_FILES = [
  'web/studio/Studio.tsx',
  'web/studio/useStudio.ts',
  'web/studio/hooks/useStudioGenerate.ts',
  'web/studio/hooks/useStudioQueue.ts',
]

function sourceOf(relative: string): string {
  return readFileSync(resolve(ROOT, relative), 'utf8')
}

describe('strict TS boundaries', () => {
  it.each(GUARDED_FILES)('%s contains no `as any` escape hatch', (file) => {
    const hits = sourceOf(file)
      .split('\n')
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) => /as any\b/.test(line) && !line.startsWith('//') && !line.startsWith('*'))
    expect(hits).toEqual([])
  })

  it('keeps the Studio context shape free of the wide form record', () => {
    const context = sourceOf('web/studio/StudioContext.tsx')
    expect(context).not.toMatch(/form:\s*Record<string,\s*unknown>/)
  })
})
