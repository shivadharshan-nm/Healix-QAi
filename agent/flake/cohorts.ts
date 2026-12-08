import type { Observation } from '../workflow/records.js'

export const cohortLabels = ['before/fast', 'before/slow', 'after/fast', 'after/slow', 'after/broken'] as const
export type CohortLabel = typeof cohortLabels[number]

export async function verifyCohorts(
  execute: (label: CohortLabel) => Promise<Observation[]>,
  earlyFailure: (row: Observation) => boolean,
  productFailure: (row: Observation) => boolean,
  healthyPass: (row: Observation) => boolean = row => row.status === 'pass',
) {
  const observations: Observation[] = []
  const trials = []
  let verified = true
  for (const label of cohortLabels) {
    const rows = await execute(label)
    const shouldFail = label === 'before/slow' || label === 'after/broken'
    const meetsEvidence = label === 'before/slow' ? earlyFailure : label === 'after/broken' ? productFailure : healthyPass
    verified &&= rows.length === 2 && rows.every(row =>
      row.status === (shouldFail ? 'fail' : 'pass') && meetsEvidence(row) && row.evidence.length > 0)
    observations.push(...rows)
    trials.push({
      label, pass: rows.filter(row => row.status === 'pass').length, fail: rows.filter(row => row.status === 'fail').length,
      error: rows.filter(row => row.status === 'error').length, evidence: rows.flatMap(row => row.evidence.map(item => item.id)),
    })
  }
  return { verified, observations, trials }
}
