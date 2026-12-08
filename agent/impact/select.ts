import { z } from 'zod'
import type { History } from '../integrations/history.js'
import type { Observation, Run } from '../workflow/records.js'
import { checks, featurePaths, sharedPath } from './map.js'

export const selectionSchema = z.object({
  selected: z.array(z.string()), skipped: z.array(z.string()), reasons: z.record(z.string(), z.string()),
  risk: z.enum(['low', 'medium', 'high']), factors: z.array(z.string()),
  fallback: z.boolean(), history: z.record(z.string(), z.number()),
})
export type Selection = z.infer<typeof selectionSchema>

export function ranking(history: History, repository: string) {
  const failures = new Map<string, number>()
  const eligible = history.runs(100).filter(run => run.repository === repository && run.partition === 'ordinary'
    && run.mode !== 'selective' && (run.status === 'pass' || run.status === 'fail') && run.scenario === 'candidate')
    .slice(0, 20)
  for (const run of eligible) {
    if (history.load(run.id, 'executionScope') !== 'all') continue
    const ids = new Set(history.observations(run.id).filter(row => row.kind !== 'replay' && row.status === 'fail').map(row => row.checkId))
    for (const id of ids) failures.set(id, (failures.get(id) ?? 0) + 1)
  }
  return Object.fromEntries(failures)
}

export interface ImpactMap {
  checks: Record<string, { file: string; features: string[]; smoke: boolean }>
  featuresFor(path: string): string[]
  shared(path: string): boolean
  includeUnmappedChecks?: boolean
}

const fixtureMap: ImpactMap = {
  checks: Object.fromEntries(Object.entries(checks).map(([id, check]) => [id, {
    file: check.file, features: [check.feature], smoke: check.feature === 'smoke',
  }])),
  featuresFor: path => featurePaths.filter(entry => entry.route.test(path)).flatMap(entry => [...entry.features]),
  shared: path => sharedPath.test(path),
}

export function select(paths: string[], ids: string[], history: Record<string, number>, drift = false, map: ImpactMap = fixtureMap): Selection {
  const direct = new Set(paths)
  const features = new Set<string>()
  const factors = new Set<string>()
  let fallback = !paths.length || drift || paths.length > 8
  if (!paths.length) factors.add('No usable changeset')
  if (drift) factors.add('Playwright inventory differs from the versioned map')
  if (paths.length > 8) factors.add('Change spans more than eight paths')
  for (const path of paths) {
    if (Object.values(map.checks).some(item => item.file === path)) {
      factors.add(`Direct check file: ${path}`)
    } else if (map.shared(path)) {
      fallback = true
      factors.add(`Shared code, configuration, or high-risk dependency: ${path}`)
    } else {
      const matching = map.featuresFor(path)
      if (matching.length) {
        for (const feature of matching) features.add(feature)
        factors.add(`Mapped features: ${matching.join(', ')}`)
      } else {
        fallback = true
        factors.add(`Unmapped path: ${path}`)
      }
    }
  }
  const reasons: Record<string, string> = {}
  const selected: string[] = []
  const skipped: string[] = []
  const ordered = [...new Set(ids)].sort((a, b) => (history[b] ?? 0) - (history[a] ?? 0) || a.localeCompare(b))
  for (const id of ordered) {
    const check = map.checks[id]
    const reason = fallback ? 'Full fallback triggered by the risk factors'
      : check?.smoke ? 'Required smoke check'
      : check && direct.has(check.file) ? 'Check file changed directly'
      : check?.features.some(feature => features.has(feature)) ? `Mapped features: ${check.features.filter(feature => features.has(feature)).join(', ')}`
      : map.includeUnmappedChecks && !check?.features.length ? 'Discovered check without a configured feature'
      : undefined
    reasons[id] = reason ?? 'No matching change, direct test edit, or smoke obligation'
    if (reason) selected.push(id)
    else skipped.push(id)
  }
  return {
    selected, skipped, reasons, factors: [...factors], fallback, history,
    risk: fallback ? 'high' : features.has('refund') || features.has('chat') ? 'medium' : 'low',
  }
}

export function compareSelection(run: Run, rows: Observation[], executed: string[], durationMs: number) {
  const failures = [...new Set(rows.filter(row => row.kind !== 'replay' && row.status === 'fail').map(row => row.checkId))]
  const observedChecks = new Set(rows.filter(row => row.kind !== 'replay' && row.status !== 'error').map(row => row.checkId))
  const knownFull = (run.mode !== 'selective' || run.skipped.length === 0)
    && !rows.some(row => row.kind !== 'replay' && row.checkId.startsWith('runner.'))
    && executed.every(id => observedChecks.has(id))
  const missed = failures.filter(id => !run.selected.includes(id))
  return {
    executed, fullSuiteObserved: knownFull, durationMs,
    observedFailures: failures, missed: knownFull ? missed : null,
    recall: knownFull && failures.length ? (failures.length - missed.length) / failures.length : null,
  }
}
