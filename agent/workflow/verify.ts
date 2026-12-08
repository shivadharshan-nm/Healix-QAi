import type { Incident, Observation } from './records.js'
import { classify } from '../triage/classify.js'

export function verifyIncident(incident: Incident, linked: Observation[], replays: Observation[], profile: 'refund' | 'generic' = 'refund'): Incident {
  const matched = replays.find(row => {
    const original = linked.find(item => item.checkId === row.checkId)
    if (!original || row.status !== 'fail' || row.comparable !== original.comparable) return false
    const diagnosis = classify({ ...row, kind: original.kind }, profile)
    return diagnosis.cause === incident.cause && diagnosis.defect === incident.title
      && row.expected === original.expected && (profile === 'generic' || row.actual === original.actual)
  })
  if (!matched || !['application', 'AI behavior'].includes(incident.cause)) return incident
  const comparable = replays.filter(row => row.checkId === matched.checkId && row.comparable === matched.comparable)
  const mixed = comparable.some(row => row.status === 'pass')
  const details = mixed
    ? 'Comparable targeted repeats both passed and reproduced the product failure, indicating intermittent behavior.'
    : 'A targeted repeat on the same configuration reproduced the outcome.'
  return {
    ...incident, confidence: 'confirmed', verification: 'reproduced',
    rationale: `${incident.rationale} ${details}`,
    observationIds: [...new Set([...incident.observationIds, ...comparable.map(row => row.id)])],
    evidenceIds: [...new Set([...incident.evidenceIds, ...comparable.flatMap(row => row.evidence.map(item => item.id))])],
  }
}
