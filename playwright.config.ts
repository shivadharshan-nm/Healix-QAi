import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 10_000,
  outputDir: process.env.QA_PLAYWRIGHT_OUTPUT ?? 'test-results',
  use: {
    baseURL: process.env.QA_TARGET ?? 'http://127.0.0.1:4173',
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
})
