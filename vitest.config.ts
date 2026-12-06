import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const ROOT = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: ROOT,
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'react',
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: [resolve(ROOT, 'test/vitest.setup.ts')],
    include: [
      'web/**/__tests__/**/*.test.{ts,tsx}',
      'shared/**/__tests__/**/*.test.ts',
    ],
    exclude: ['node_modules', 'dist', 'release', 'site', 'tools/**'],
  },
})
