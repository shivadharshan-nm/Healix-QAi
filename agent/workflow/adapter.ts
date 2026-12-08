import { availableParallelism, freemem, loadavg } from 'node:os'
import { readFileSync } from 'node:fs'
import { isAbsolute, matchesGlob, resolve } from 'node:path'
import { z } from 'zod'
import type { PlaywrightCheck } from '../integrations/playwright.js'
import type { ImpactMap } from '../impact/select.js'

const projectPath = z.string().min(1).refine(value =>
  !isAbsolute(value) && !value.includes('\\') && !value.split('/').includes('..'), 'Use a path within the project')
const patterns = z.array(z.string().min(1).max(240)).max(100)
export const adapterSchema = z.object({
  version: z.string().regex(/^[\w.-]{1,80}$/),
  playwrightConfig: projectPath.optional(),
  baseURL: z.string().url().refine(value => {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  }, 'Use an HTTP URL without credentials, query, or fragment').optional(),
  features: z.array(z.object({ id: z.string().min(1), paths: patterns, tests: patterns }).strict()).max(100),
  smoke: patterns.default([]),
  shared: patterns.default([]),
  patch: z.object({
    checkId: z.string().min(1).max(500),
    file: projectPath.refine(file => /\.(?:spec|test)\.[cm]?[jt]s$/.test(file)),
    line: z.number().int().positive(),
    rule: z.enum(['missing-await', 'hard-wait']),
    readinessSelector: z.string().min(1).max(250).optional(),
  }).strict().refine(patch => patch.rule !== 'hard-wait' || !!patch.readinessSelector, 'Set readinessSelector for hard-wait').optional(),
  workers: z.union([z.number().int().min(1).max(32), z.literal('auto')]).default(1),
  maxWorkers: z.number().int().min(1).max(32).default(4),
  passEnvironment: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
}).strict()
export type ProjectAdapter = z.infer<typeof adapterSchema>

export function readAdapter(path: string) {
  return adapterSchema.parse(JSON.parse(readFileSync(resolve(path), 'utf8')))
}

export function workerCount(adapter: ProjectAdapter) {
  if (adapter.workers !== 'auto') return Math.min(adapter.workers, adapter.maxWorkers)
  const cpus = Math.max(1, availableParallelism() - Math.ceil(loadavg()[0]))
  const memorySlots = Math.max(1, Math.floor(Math.min(freemem(), process.availableMemory()) / (512 * 1024 ** 2)))
  return Math.min(adapter.maxWorkers, cpus, memorySlots)
}

export function projectMap(adapter: ProjectAdapter, inventory: PlaywrightCheck[]): ImpactMap {
  const matches = (file: string, globs: string[]) => globs.some(glob => matchesGlob(file, glob))
  return {
    checks: Object.fromEntries(inventory.map(check => [check.id, {
      file: check.file,
      features: adapter.features.filter(feature => matches(check.file, feature.tests)).map(feature => feature.id),
      smoke: matches(check.file, adapter.smoke),
    }])),
    featuresFor: path => adapter.features.filter(feature => matches(path, feature.paths)).map(feature => feature.id),
    shared: path => path === adapter.playwrightConfig || matches(path, adapter.shared)
      || /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|playwright\.config\.[^/]+)$/.test(path),
    includeUnmappedChecks: true,
  }
}
