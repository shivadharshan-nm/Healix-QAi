import type { History } from '../agent/integrations/history.js'
import type { Observation } from '../agent/workflow/records.js'

export function wilson(successes: number, count: number) {
  if (!count) return null
  const z = 1.96
  const p = successes / count
  const denominator = 1 + z ** 2 / count
  const center = p + z ** 2 / (2 * count)
  const spread = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * count)) / count)
  return { lower: Math.max(0, (center - spread) / denominator), upper: Math.min(1, (center + spread) / denominator) }
}

function outcomes(rows: Observation[], id: string) {
  const trials = rows.filter(row => row.checkId === id)
  const passes = trials.filter(row => row.status === 'pass').length
  const errors = trials.filter(row => row.status === 'error').length
  const scored = trials.length - errors
  return {
    passRate: scored ? passes / scored : null,
    interval95: wilson(passes, scored),
    errors, scored,
    consistency: trials.find(row => row.facts.consistency)?.facts.consistency,
    trials: trials.map(row => ({
      attempt: row.attempt, status: row.status, expected: row.expected, actual: row.actual, retrieved: row.facts.retrieved,
      evidenceIds: row.evidence.map(evidence => evidence.id),
    })),
  }
}

export function compareEvalRuns(history: History, baselineId: string, candidateId: string) {
  const baseline = history.run(baselineId)
  const candidate = history.run(candidateId)
  if (!baseline || !candidate) throw new Error('Both evaluation runs must exist')
  const before = history.observations(baselineId).filter(row => row.kind === 'eval')
  const after = history.observations(candidateId).filter(row => row.kind === 'eval')
  const dimensions = ['dataset', 'scoring', 'prompt', 'model', 'policy', 'retrieval'] as const
  const changes = dimensions.filter(key => baseline.versions[key] !== candidate.versions[key])
  const comparable = baseline.versions.dataset === candidate.versions.dataset
    && baseline.versions.scoring === candidate.versions.scoring
  const only = changes.length === 1 && baseline.head === candidate.head && baseline.environment === candidate.environment ? changes[0] : undefined
  const controlledDimension = only && ['prompt', 'model', 'retrieval'].includes(only) ? only : undefined
  const ids = [...new Set([...before, ...after].map(row => row.checkId))].sort()
  return {
    baselineId, candidateId, baselineHead: baseline.head, candidateHead: candidate.head, changes, controlledDimension,
    cases: ids.map(id => {
      const old = outcomes(before, id)
      const next = outcomes(after, id)
      const comparableCase = comparable && old.trials.length === next.trials.length
        && !old.errors && !next.errors && old.scored >= 5 && next.scored >= 5
        && old.interval95 && next.interval95
      const status = !comparableCase ? 'inconclusive'
        : old.passRate === next.passRate ? 'unchanged'
        : next.interval95!.upper < old.interval95!.lower ? 'regressed'
        : next.interval95!.lower > old.interval95!.upper ? 'improved' : 'inconclusive'
      return { id, status, baseline: old, candidate: next }
    }),
  }
}
