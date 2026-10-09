import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/frame-forwarding/tests/**/*.spec.ts'],
    pool: 'forks',
    coverage: {
      provider: 'v8',
      include: ['packages/frame-forwarding/browser/**/*.ts', 'packages/frame-forwarding/electron/**/*.ts'],
      exclude: ['**/types.ts', '**/index.ts'],
      thresholds: { perFile: true, lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
})
