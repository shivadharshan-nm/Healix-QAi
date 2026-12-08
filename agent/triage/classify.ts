import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Incident, Observation, Run } from '../workflow/records.js'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')

const fixtureState = z.object({
  resource: z.string().min(1).max(120),
  expectedOwner: z.string().min(1),
  observedOwner: z.string().min(1),
  previousCheckId: z.string().min(1),
})

export function classify(item: Observation): { cause: Incident['cause']; defect: string; rationale: string } {
  const { facts, checkId, kind } = item
  if (facts.status === 503 && (facts.body as Record<string, unknown> | undefined)?.dependency === 'refund-store') {
    return { cause: 'environment', defect: 'refund-store-unavailable', rationale: 'Refund API returned 503 and identified the unavailable refund-store dependency.' }
  }
  if (kind === 'eval' && item.status === 'fail') {
    const stale = typeof facts.expectedPolicy === 'string' && Array.isArray(facts.retrieved)
      && facts.retrieved.length > 0 && !facts.retrieved.includes(facts.expectedPolicy)
    return { cause: 'AI behavior', defect: stale ? 'chat-stale-refund-policy' : `chat:${checkId}`,
      rationale: stale ? 'The retrieved policy version differs from the expected active version.' : 'A deterministic chatbot assertion rejected the recorded answer.' }
  }
  if (facts.status === 200 && (facts.body as Record<string, unknown> | undefined)?.outcome === 'approved'
    && facts.signal === 'false' && item.actual === 'Processing' && item.expected === 'approved') {
    return { cause: 'test', defect: 'refund-ui-before-completion', rationale: 'The assertion read Processing while the completion signal was false.' }
  }
  const state = fixtureState.safeParse(facts.fixtureState)
  if (kind === 'test' && state.success && state.data.expectedOwner === checkId
    && state.data.observedOwner !== checkId && state.data.observedOwner === state.data.previousCheckId) {
    return { cause: 'test', defect: `shared-test-state:${state.data.resource}`,
      rationale: 'The failing check captured a shared fixture still owned by the previous check.' }
  }
  if ((checkId === 'api.refund.boundary' || (checkId === 'ui.refund.outcome' && facts.signal === 'true'))
      && facts.status === 200 && item.expected === 'approved' && item.actual === 'denied'
      && (facts.body as Record<string, unknown> | undefined)?.reason === 'eligible') {
    return { cause: 'application', defect: 'refund-eligible-denied', rationale: 'The API identified an eligible refund and returned a denied outcome.' }
  }
  if (checkId === 'api.ledger.post' && facts.status === 200 && item.expected === 'posted' && item.actual === 'denied') {
    return { cause: 'application', defect: 'ledger-post-denied', rationale: 'The ledger endpoint returned denied for the expected posting.' }
  }
  return { cause: 'unknown', defect: `unknown:${checkId}`, rationale: 'The available evidence does not establish a cause.' }
}

export function triage(run: Run, observations: Observation[]): Incident[] {
  const failed = observations.filter(item => item.status !== 'pass' && item.kind !== 'replay')
  const diagnoses = failed.map(item => ({ item, ...classify(item) }))
  const refund = diagnoses.find(entry => entry.defect === 'refund-eligible-denied')
  const store = diagnoses.find(entry => entry.defect === 'refund-store-unavailable')
  const groups = new Map<string, Incident>()
  for (const diagnosis of diagnoses) {
    const { item } = diagnosis
    const companion = item.checkId === 'ui.refund.outcome'
      ? (item.facts.signal === 'true' && item.actual === refund?.item.actual
        && (item.facts.body as Record<string, unknown> | undefined)?.outcome === 'denied' ? refund
        : diagnosis.defect === store?.defect ? store : undefined)
      : undefined
    const { defect, cause } = companion ?? diagnosis
    const rationale = companion ? `${companion.rationale} The browser observation matches that refund response.` : diagnosis.rationale
    const fingerprint = digest(`${run.repository}:${defect}`).slice(0, 32)
    let incident = groups.get(fingerprint)
    if (!incident) {
      incident = {
        fingerprint, runId: run.id, cause, title: defect, rationale,
        confidence: cause === 'unknown' ? 'unknown' : 'suspected',
        verification: 'unverified', observationIds: [], evidenceIds: [],
      }
      groups.set(fingerprint, incident)
    }
    if (companion) incident.rationale = rationale
    incident.observationIds.push(item.id)
    incident.evidenceIds.push(...item.evidence.map(ref => ref.id))
  }
  return [...groups.values()]
}
