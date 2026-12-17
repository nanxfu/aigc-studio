import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import './helpers/telemetry-guard.mjs'

afterEach(() => {
  cleanup()
})
