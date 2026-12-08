import { z } from 'zod'
import type { History } from '../integrations/history.js'
import type { Action, Result } from './records.js'

export interface Publisher {
  find(action: Action): Promise<Result | undefined>
  create(action: Action): Promise<Result>
  resume?(action: Action): Promise<Result>
}

export const repositorySchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/)
export const commitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)

export async function publish(history: History, id: string, approved: {
  repository: string; head: string; dryRun: boolean; real: boolean
}, publisher?: Publisher) {
  const action = history.action(id)
  if (!action) throw new Error('Action is absent from the run history')
  const run = history.run(action.runId)
  const incident = history.incidents(action.runId).find(item => item.fingerprint === action.fingerprint)
  if (!run || !incident || run.status === 'running' || run.head !== approved.head || action.head !== approved.head
    || run.repository !== approved.repository || action.repository !== approved.repository) {
    throw new Error('Approval does not match the persisted run, action, repository, and commit')
  }
  if (action.operation === 'jira' && (incident.confidence !== 'confirmed' || incident.verification !== 'reproduced'
    || !['application', 'AI behavior'].includes(incident.cause))) throw new Error('Incident is ineligible for Jira')
  if (action.operation === 'draft-pr' && (incident.cause !== 'test' || incident.verification !== 'verified')) {
    throw new Error('Draft patch was not verified')
  }
  if (approved.real) {
    repositorySchema.parse(approved.repository)
    commitSchema.parse(approved.head)
    if (run.fixture) throw new Error('Fixture actions may only use the fake publisher')
  }
  if (!approved.dryRun && !approved.real && !run.fixture) throw new Error('Fake publication requires fixture history')
  if (approved.dryRun || action.result) return action
  if (!publisher) throw new Error('No publisher configured')

  const existing = await publisher.find(action)
  if (existing) {
    history.complete(action, existing)
    return history.action(id)!
  }
  if (!history.claim(action)) {
    const latest = history.action(id)!
    if (latest.result) return latest
    if (!publisher.resume) throw new Error('Action pending reconciliation. Retry its lookup after the remote request settles.')
    history.complete(action, await publisher.resume(action))
    return history.action(id)!
  }
  const result = await publisher.create(action)
  history.complete(action, result)
  return history.action(id)!
}
