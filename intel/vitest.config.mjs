// The Intelligence Registry's own tool tests (S1). Kept apart from the app's suite: `npx vitest run -c intel/vitest.config.mjs`.
// The probes themselves live in src/intel-probes/, inside the app's existing include.
import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    include: ['intel/test/**/*.test.mjs'],
    environment: 'node',
    testTimeout: 120000,
  },
})
