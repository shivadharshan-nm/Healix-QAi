import { createHash } from 'node:crypto'
import { z } from 'zod'
import { classifyRefund } from '../../healix-qai-app/diagnostics.js'
import type { Incident, Observation, Run } from '../workflow/records.js'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')

const fixtureState = z.object({
  resource: z.string().min(1).max(120),
  expectedOwner: z.string().min(1),
  observedOwner: z.string().min(1),
  previousCheckId: z.string().min(1),
})

export interface Diagnosis { cause: Incident['cause']; defect: string; rationale: string }

const failureEvidence = z.object({
  component: z.string().regex(/^[\w./:-]{1,120}$/),
  operation: z.string().regex(/^[\w./:-]{1,120}$/),
  code: z.string().regex(/^[\w.-]{1,80}$/),
  category: z.enum(['application', 'test', 'environment', 'AI behavior']),
  reproduction: z.array(z.string().min(1).max(500)).max(8).optional(),
})

export function observedFailure(row: Observation) {
  const parsed = failureEvidence.safeParse(row.facts.failure)
  return parsed.success ? parsed.data : undefined
}

export function classify(item: Observation, profile: 'refund' | 'generic' = 'refund'): Diagnosis {
  const { facts, checkId, kind } = item
  if (profile === 'refund') {
    const diagnosis = classifyRefund(item)
    if (diagnosis) return diagnosis
  }
  const state = fixtureState.safeParse(facts.fixtureState)
  if (kind === 'test' && state.success && state.data.expectedOwner === checkId
    && state.data.observedOwner !== checkId && state.data.observedOwner === state.data.previousCheckId) {
    return { cause: 'test', defect: `shared-test-state:${state.data.resource}`,
      rationale: 'The failing check captured a shared fixture still owned by the previous check.' }
  }
  const failure = observedFailure(item)
  if (failure && (failure.category !== 'application' || item.expected !== item.actual) && item.status === 'fail') {
    return {
      cause: failure.category, defect: `${failure.component}:${failure.operation}:${failure.code}`,
      rationale: `The check recorded ${failure.code} while running ${failure.operation} in ${failure.component}.`,
    }
  }
  const assertion = item.evidence.find(ref => ref.kind === 'assertion')?.detail ?? item.actual
  const signature = assertion.replace(/\x1b\[[\d;]*m/g, '').split('\n').filter(Boolean)[0]?.trim() ?? ''
  return { cause: 'unknown', defect: `unknown:${checkId}:${digest(signature).slice(0, 10)}`,
    rationale: 'The available evidence does not establish a cause.' }
}

export function triage(run: Run, observations: Observation[]): Incident[] {
  const failed = observations.filter(item => item.status !== 'pass' && item.kind !== 'replay')
  const groups = new Map<string, Incident>()
  const profile = run.versions.projectAdapter ? 'generic' : 'refund'
  for (const item of failed) {
    const { defect, cause, rationale } = classify(item, profile)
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
    incident.observationIds.push(item.id)
    incident.evidenceIds.push(...item.evidence.map(ref => ref.id))
  }
  return [...groups.values()]
}
