import { z } from 'zod'
import { digest, observedFailure } from './classify.js'
import type { Action, Incident, Observation, Run } from '../workflow/records.js'
import { redact } from '../workflow/redact.js'

export const issueSchema = z.object({
  summary: z.string().min(1).max(200),
  expected: z.array(z.string()),
  actual: z.array(z.string()),
  reproduction: z.array(z.string()).min(1),
  missing: z.array(z.string()),
  commit: z.string(),
  environment: z.string(),
  evidence: z.array(z.object({ id: z.string(), url: z.string().url().optional() })),
})

export function issueAction(run: Run, incident: Incident, observations: Observation[], evidenceUrl?: string): Action | undefined {
  if (incident.confidence !== 'confirmed' || incident.verification !== 'reproduced'
    || !['application', 'AI behavior'].includes(incident.cause)) return
  const rows = observations.filter(item => incident.observationIds.includes(item.id) && item.kind !== 'replay')
  const ledger = incident.title === 'ledger-post-denied'
  const providedSteps = rows.flatMap(row => observedFailure(row)?.reproduction ?? [])
  const reproduction = run.versions.projectAdapter
    ? ['Check out the recorded project revision.', ...providedSteps,
      ...rows.filter(row => !observedFailure(row)?.reproduction?.length).map(row => `Run Playwright check ${row.checkId}.`)]
    : incident.cause === 'AI behavior'
    ? [`Start the support app with policy ${run.versions.policy} and model ${run.versions.model}.`,
      ...rows.map(item => `Run the chatbot case ${item.checkId} in dataset ${run.versions.dataset}.`)]
    : ledger ? ['Start the affected checkout.', 'GET /api/ledger.']
      : ['Start the affected checkout.', 'GET /api/refund?purchased=2026-05-01 or submit that date on the refund page. The Healix QAi fixture clock is 2026-05-15.']
  if (run.fixture && !run.versions.projectAdapter && run.scenario !== 'candidate') reproduction.unshift(`Set QA_SCENARIO=${run.scenario} in the isolated Healix QAi app.`)
  const unique = (values: string[]) => [...new Set(values)]
  const payload = issueSchema.parse(redact({
    summary: `[QA] ${incident.title.replaceAll('-', ' ')}`,
    expected: unique(rows.map(item => `${item.checkId}: ${item.expected}`)),
    actual: unique(rows.map(item => `${item.checkId}: ${item.actual}`)),
    reproduction: unique(reproduction),
    missing: evidenceUrl ? [] : ['Hosted evidence URL is unavailable. Look up the evidence IDs in this run report.'],
    commit: run.head, environment: run.environment,
    evidence: incident.evidenceIds.map(id => ({ id, url: evidenceUrl })),
  }))
  return {
    id: `qa-${digest(`jira:${run.repository}:${incident.fingerprint}`).slice(0, 32)}`,
    fingerprint: incident.fingerprint, runId: run.id, repository: run.repository, head: run.head,
    status: 'proposed', operation: 'jira', payload,
  }
}
