import { z } from 'zod'
import { scenarioSchema } from '../../healix-qai-app/server.js'

export const modeSchema = z.enum(['shadow', 'selective', 'full'])
export const versionSchema = z.object({
  dataset: z.string(), prompt: z.string(), model: z.string(), policy: z.string(),
  retrieval: z.string(), projectAdapter: z.string().optional(), scoring: z.string(), impact: z.string(), investigator: z.string(),
})
export const runSchema = z.object({
  id: z.string().uuid(),
  repository: z.string(),
  base: z.string(),
  head: z.string(),
  environment: z.string(),
  versions: versionSchema,
  scenario: scenarioSchema,
  mode: modeSchema,
  fixture: z.boolean(),
  partition: z.enum(['ordinary', 'held-out']),
  status: z.enum(['running', 'pass', 'fail', 'error']),
  selected: z.array(z.string()),
  skipped: z.array(z.string()),
  started: z.string(),
})
export type Run = z.infer<typeof runSchema>
export const evidenceSchema = z.object({ id: z.string(), kind: z.string(), detail: z.string() })
export type Evidence = z.infer<typeof evidenceSchema>
export const observationSchema = z.object({
  id: z.string(), runId: z.string(), checkId: z.string(),
  kind: z.enum(['test', 'eval', 'replay']),
  attempt: z.number().int().positive(),
  comparable: z.string(),
  status: z.enum(['pass', 'fail', 'error']),
  expected: z.string(),
  actual: z.string(),
  durationMs: z.number().nonnegative(),
  evidence: z.array(evidenceSchema),
  facts: z.record(z.string(), z.unknown()),
})
export type Observation = z.infer<typeof observationSchema>
export const incidentSchema = z.object({
  fingerprint: z.string(), runId: z.string(),
  cause: z.enum(['application', 'test', 'environment', 'AI behavior', 'unknown']),
  title: z.string(), confidence: z.enum(['confirmed', 'suspected', 'unknown']),
  rationale: z.string(),
  verification: z.enum(['unverified', 'reproduced', 'verified']),
  observationIds: z.array(z.string()), evidenceIds: z.array(z.string()),
  externalKey: z.string().optional(),
})
export type Incident = z.infer<typeof incidentSchema>
export const actionSchema = z.object({
  id: z.string().regex(/^qa-[a-f0-9]{32}$/),
  fingerprint: z.string(), runId: z.string().uuid(), repository: z.string(),
  head: z.string(), operation: z.enum(['jira', 'draft-pr']),
  status: z.enum(['proposed', 'pending', 'published']),
  payload: z.record(z.string(), z.unknown()),
  result: z.object({ key: z.string(), url: z.string() }).optional(),
})
export type Action = z.infer<typeof actionSchema>
export type Result = NonNullable<Action['result']>
