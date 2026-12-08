import type { History } from '../agent/integrations/history.js'
import type { Observation } from '../agent/workflow/records.js'

function outcomes(rows: Observation[], id: string) {
  const trials = rows.filter(row => row.checkId === id)
  const states = new Set(trials.map(row => row.status))
  return {
    status: trials.length && states.size === 1 && !states.has('error') ? trials[0].status : 'inconclusive',
    trials: trials.map(row => ({
      attempt: row.attempt, expected: row.expected, actual: row.actual, retrieved: row.facts.retrieved,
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
        && old.status !== 'inconclusive' && next.status !== 'inconclusive'
      const status = !comparableCase ? 'inconclusive'
        : old.status === next.status ? 'unchanged' : next.status === 'pass' ? 'improved' : 'regressed'
      return { id, status, baseline: old, candidate: next }
    }),
  }
}
