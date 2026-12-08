import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compareEvalRuns } from '../evals/compare.js'
import { toxicityReferenceReport } from '../evals/dataset.js'
import { FakePublisher } from '../agent/integrations/fake.js'
import { startRun, type Plan, type Workspace } from '../agent/workflow/run.js'
import { publish } from '../agent/workflow/publish.js'
import { currentHead } from '../agent/workflow/git.js'
import { patchSchema } from '../agent/flake/patch.js'
import { impactCases, triageCases } from './cases.js'

export const localRepository = 'local/healix-qai'

export function localPlan(workspace: Workspace): Plan {
  const head = currentHead(workspace.root)
  return {
    repository: localRepository, base: head, head, scenario: 'candidate', mode: 'shadow',
    model: 'fixture-stable', modelLive: false, fixture: true, partition: 'ordinary', scope: 'all',
    paths: ['healix-qai-app/policies/refund-v2.json'],
  }
}

export async function walkthrough(workspace: Workspace, repository = localRepository) {
  const plan = { ...localPlan(workspace), repository }
  const baseline = await startRun(workspace, { ...plan, scenario: 'baseline', mode: 'full' })
  const candidate = await startRun(workspace, { ...plan, scenario: 'stale' })
  const timing = await startRun(workspace, { ...plan, scenario: 'slow', flakeFixture: true, scope: 'tests' })
  assert.equal(baseline.run.status, 'pass')
  assert.equal(candidate.run.status, 'fail')
  assert.equal(timing.run.status, 'fail')
  assert.ok(workspace.history.actions(candidate.run.id).some(action => action.operation === 'jira'))
  assert.ok(workspace.history.actions(timing.run.id).some(action => action.operation === 'draft-pr'))
  return {
    fixture: true, baseline, candidate, timing,
    comparison: compareEvalRuns(workspace.history, baseline.run.id, candidate.run.id),
    jira: workspace.history.actions(candidate.run.id),
    draft: workspace.history.actions(timing.run.id),
  }
}

export async function benchmark(workspace: Workspace) {
  mkdirSync(workspace.output, { recursive: true })
  const { history, output } = workspace
  const plan = { ...localPlan(workspace), repository: `local/benchmark-${randomUUID()}`, partition: 'held-out' } as const
  const run = (overrides: Partial<Plan> = {}) => startRun(workspace, { ...plan, ...overrides })
  const healthy = await run({ scenario: 'baseline', scope: 'evals', mode: 'full' })
  const controlled = await run({ scope: 'evals', mode: 'full' })
  const versionBefore = await run({ model: 'fixture-v1', scope: 'evals', mode: 'full' })
  const versionAfter = await run({ model: 'fixture-v2', scope: 'evals', mode: 'full' })
  assert.equal(healthy.run.status, 'pass')
  assert.equal(controlled.run.status, 'pass')

  const impact = []
  const fullByScenario = new Map<string, string>()
  for (const entry of impactCases) {
    const full = await run({ scenario: entry.scenario, paths: [entry.path] })
    const selected = await run({ scenario: entry.scenario, paths: [entry.path], mode: 'selective' })
    assert.ok(full.coverage && selected.coverage && full.coverage.missed)
    assert.equal(full.coverage.observedFailures.length, entry.failures, entry.id)
    assert.equal(full.coverage.missed.length, entry.missed, entry.id)
    assert.deepEqual(selected.coverage.observedFailures.toSorted(), full.coverage.observedFailures.filter(id => full.run.selected.includes(id)).toSorted())
    if (!fullByScenario.has(entry.scenario)) fullByScenario.set(entry.scenario, full.run.id)
    impact.push({
      id: entry.id, head: full.run.head, fullId: full.run.id, selectiveId: selected.run.id,
      selected: full.run.selected.length, suite: full.coverage.executed.length,
      regressions: full.coverage.observedFailures, missed: full.coverage.missed,
      recall: full.coverage.recall, fullMs: full.coverage.durationMs, selectedMs: selected.coverage.durationMs,
    })
  }

  for (const scenario of ['environment', 'ambiguous'] as const) {
    fullByScenario.set(scenario, (await run({ scenario, scope: 'tests', mode: 'full' })).run.id)
  }
  const flake = await run({ scenario: 'slow', scope: 'tests', flakeFixture: true, mode: 'full' })
  fullByScenario.set('slow', flake.run.id)
  assert.equal(flake.run.status, 'fail')
  const draft = history.actions(flake.run.id).find(action => action.operation === 'draft-pr')
  assert.ok(draft, `Missing verified draft in ${flake.path}`)
  const patch = patchSchema.parse(draft.payload)

  const labels = triageCases.flatMap(entry => {
    const id = fullByScenario.get(entry.scenario)!
    const rows = history.observations(id).filter(item => item.kind !== 'replay' && item.status === 'fail')
    const incidents = history.incidents(id)
    return entry.checks.map(checkId => {
      const observed = rows.filter(row => row.checkId === checkId)
      assert.ok(observed.length > 0, `Missing benchmark observation: ${checkId}`)
      const candidates = [...new Set(incidents.filter(item => observed.some(row => item.observationIds.includes(row.id))).map(item => item.cause))]
      return { scenario: entry.scenario, checkId, expected: entry.cause, actual: candidates.join(', '), runId: id }
    })
  })
  assert.deepEqual(labels.filter(row => row.expected !== row.actual), [], 'Triage mismatches')

  const staleId = fullByScenario.get('stale')!
  const stale = compareEvalRuns(history, healthy.run.id, staleId)
  const retrievalOnly = compareEvalRuns(history, controlled.run.id, staleId)
  const versions = compareEvalRuns(history, versionBefore.run.id, versionAfter.run.id)
  assert.equal(stale.cases.filter(item => item.status === 'regressed').length, 3)
  assert.equal(retrievalOnly.controlledDimension, 'retrieval')
  assert.equal(versions.controlledDimension, 'model')
  for (const status of ['regressed', 'improved', 'inconclusive']) assert.equal(versions.cases.filter(item => item.status === status).length, 1, status)

  const productId = fullByScenario.get('product')!
  const productIssue = history.actions(productId).find(action => action.operation === 'jira')
  const ledgerIssue = history.actions(fullByScenario.get('ledger')!).find(action => action.operation === 'jira')
  const chatIssue = history.actions(staleId).find(action => action.operation === 'jira')
  assert.ok(productIssue && ledgerIssue && chatIssue)
  assert.equal(history.actions(productId).filter(action => action.operation === 'jira').length, 1)
  assert.notEqual(productIssue.fingerprint, ledgerIssue.fingerprint)
  assert.equal(history.actions(fullByScenario.get('environment')!).length, 0)
  assert.equal(history.actions(fullByScenario.get('ambiguous')!).length, 0)
  const rep = await run({ scenario: 'product', scope: 'tests', mode: 'full' })
  assert.equal(history.actions(rep.run.id)[0]?.id, productIssue.id)
  const remote = new FakePublisher(':memory:', true)
  let writes: number
  let keys: string[]
  let draftKey: string
  try {
    const send = (action: typeof productIssue) => publish(history, action.id, {
      repository: action.repository, head: action.head, real: false, dryRun: false,
    }, remote)
    await assert.rejects(send(productIssue), /lost response/)
    const first = await send(productIssue)
    const repeated = await send(productIssue)
    assert.deepEqual(first.result, repeated.result)
    const others = await Promise.all([send(chatIssue), send(ledgerIssue)])
    const created = await send(draft)
    assert.equal(remote.count(), 4)
    keys = [first, ...others].map(item => item.result!.key)
    draftKey = created.result!.key
    writes = remote.count() - 1
  } finally {
    remote.close()
  }

  const all = impact.flatMap(row => row.regressions)
  const captured = impact.reduce((count, row) => count + row.regressions.length - row.missed.length, 0)
  const report = {
    fixture: true, heldOut: plan.partition, measuredAt: new Date().toISOString(), environment: flake.run.environment,
    evals: { stale, retrievalOnly, versions, toxicity: toxicityReferenceReport() },
    selection: { cases: impact, captured, total: all.length, missed: all.length - captured, recall: captured / all.length,
      smokeOnlyRecall: all.filter(id => id === 'api.health').length / all.length },
    triage: {
      correct: labels.filter(row => row.expected === row.actual).length, total: labels.length,
      allApplicationBaseline: labels.filter(row => row.expected === 'application').length,
      labels, expectedJiraIssues: 3, jiraWrites: writes, duplicateIssues: writes - 3, keys,
      brokenRefundSymptoms: history.incidents(productId)[0].observationIds.filter(id =>
        history.observations(productId).some(row => row.id === id && row.kind === 'test')).length,
    },
    flake: { runId: flake.run.id, primaryStatus: flake.run.status, trials: patch.trials, draftKey },
  }
  const path = resolve(output, 'benchmark.json')
  writeFileSync(path, JSON.stringify(report, null, 2))
  return { path, selection: report.selection, triage: { ...report.triage, labels: undefined }, flake: report.flake }
}
