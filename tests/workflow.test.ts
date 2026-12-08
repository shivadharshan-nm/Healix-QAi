import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { History } from '../agent/integrations/history.js'
import { FakePublisher } from '../agent/integrations/fake.js'
import { checks } from '../agent/impact/map.js'
import { compareSelection, ranking, select } from '../agent/impact/select.js'
import { classify, triage } from '../agent/triage/classify.js'
import { issueAction } from '../agent/triage/issues.js'
import { completionPatch, seedTimingFixture } from '../agent/flake/patch.js'
import { canReplay, decisionSchema } from '../agent/workflow/investigate.js'
import { verifyIncident } from '../agent/workflow/verify.js'
import { publish } from '../agent/workflow/publish.js'
import { redact } from '../agent/workflow/redact.js'
import type { Evidence, Observation, Run } from '../agent/workflow/records.js'
import { toxicity, toxicityReferenceReport } from '../evals/dataset.js'
import { compareEvalRuns } from '../evals/compare.js'

function sampleRun(fields: Partial<Run> = {}): Run {
  return {
    id: randomUUID(), repository: 'local/refund-demo', base: 'b'.repeat(40), head: 'a'.repeat(40),
    environment: 'test', versions: { dataset: 'cases-1', model: 'm1', prompt: 'p1', policy: 'refund-v2',
      retrieval: 'refund-v2', scoring: 'r1', impact: 'map1', investigator: 'fixture' },
    scenario: 'candidate', mode: 'shadow', fixture: true, status: 'fail', partition: 'ordinary',
    selected: [], skipped: [], started: '2026-05-15T00:00:00.000Z', ...fields,
  }
}

function observation(run: Run, fields: Partial<Observation> = {}): Observation {
  const id = randomUUID()
  const evidence: Evidence[] = [{ id: `${id}:assertion`, kind: 'assertion', detail: 'Expected approved. Received denied.' }]
  return {
    id, runId: run.id, checkId: 'api.refund.boundary', kind: 'test', attempt: 1, comparable: 'candidate',
    status: 'fail', expected: 'approved', actual: 'denied', durationMs: 10,
    facts: { status: 200, body: { reason: 'eligible', outcome: 'denied' } }, evidence, ...fields,
  }
}

test('policy changes select related API, browser, and chatbot checks and preserve fallback rules', () => {
  const ids = Object.keys(checks)
  const result = select(['healix-qai-app/policies/refund-v2.json'], ids, { 'ui.refund.outside': 3 })
  assert.equal(result.selected[0], 'ui.refund.outside')
  for (const id of ['api.health', 'api.refund.boundary', 'ui.refund.outcome', 'eval.refund.window']) assert.ok(result.selected.includes(id))
  assert.ok(result.skipped.includes('api.shipping'))
  assert.match(result.reasons['api.shipping'], /No matching change/)
  assert.equal(result.risk, 'medium')
  for (const path of ['new/refund.ts', 'package-lock.json', 'agent/workflow/run.ts', 'healix-qai-app/server.ts']) {
    const broad = select([path], ids, {})
    assert.equal(broad.risk, 'high')
    assert.equal(broad.selected.length, ids.length)
  }
  assert.ok(select(['tests/other.spec.ts'], ids, {}).selected.includes('api.ledger.post'))
  assert.equal(select(['healix-qai-app/shipping/help.ts'], [...ids, 'new.check'], {}, true).skipped.length, 0)
})

test('history learns only from full ordinary runs and reports skipped tests as unobserved', () => {
  const history = new History(':memory:')
  try {
    const ordinary = sampleRun()
    const heldOut = sampleRun({ partition: 'held-out' })
    const selective = sampleRun({ mode: 'selective', skipped: ['api.refund.boundary'] })
    for (const run of [ordinary, heldOut, selective]) {
      history.saveRun(run)
      history.recordExecution(run.id, [observation(run)], {}, 'all')
    }
    assert.deepEqual(ranking(history, ordinary.repository), { 'api.refund.boundary': 1 })
    assert.equal(compareSelection(selective, [], [], 1).missed, null)
    assert.deepEqual(compareSelection(ordinary, history.observations(ordinary.id), [], 1).missed, ['api.refund.boundary'])
  } finally { history.close() }
})

test('grouping requires shared evidence and ambiguous HTTP errors stay unknown', () => {
  const run = sampleRun()
  const api = observation(run)
  const browser = observation(run, { checkId: 'ui.refund.outcome', facts: { ...api.facts, signal: 'true' } })
  const ledger = observation(run, { checkId: 'api.ledger.post', expected: 'posted' })
  const result = triage(run, [api, browser, ledger])
  assert.equal(result.length, 2)
  assert.deepEqual(result[0].observationIds, [api.id, browser.id])
  assert.notEqual(result[0].fingerprint, result[1].fingerprint)
  assert.equal(classify(observation(run, { checkId: 'ui.refund.outcome', actual: 'Processing', facts: { status: 500, signal: 'false' } })).cause, 'unknown')
  assert.equal(classify(observation(run, { facts: { status: 503, body: { dependency: 'refund-store' } } })).cause, 'environment')
  assert.equal(issueAction(run, result[0], [api, browser]), undefined)
  assert.equal(verifyIncident(result[0], [api, browser], [{ ...api, status: 'pass' }]).verification, 'unverified')
  const mixed = verifyIncident(result[0], [api, browser], [
    observation(run, { kind: 'replay', status: 'pass' }),
    observation(run, { kind: 'replay' }),
  ])
  assert.match(mixed.rationale, /intermittent behavior/)
  assert.equal(classify(browser).cause, 'application')
  const leakedFixture = observation(run, {
    checkId: 'api.fixture.reset', facts: { fixtureState: {
      resource: 'support-session', expectedOwner: 'api.fixture.reset',
      observedOwner: 'api.fixture.setup', previousCheckId: 'api.fixture.setup',
    } },
  })
  assert.equal(classify(leakedFixture).defect, 'shared-test-state:support-session')
})

test('approved Jira action survives an interrupted write and duplicate diagnosis', async () => {
  const history = new History(':memory:')
  const remote = new FakePublisher(':memory:', true)
  try {
    const first = sampleRun()
    const next = sampleRun({ head: 'c'.repeat(40) })
    const add = (run: Run) => {
      history.saveRun(run)
      const row = observation(run)
      const incident = verifyIncident(triage(run, [row])[0], [row], [observation(run, { kind: 'replay' })])
      history.saveIncident(incident)
      return history.propose(issueAction(run, incident, [row])!)
    }
    const action = add(first)
    const approved = { repository: first.repository, head: first.head, real: false, dryRun: false }
    await assert.rejects(() => publish(history, action.id, { ...approved, head: next.head }, remote), /Approval does not match/)
    assert.equal((await publish(history, action.id, { ...approved, dryRun: true }, remote)).status, 'proposed')
    assert.equal(remote.count(), 0)
    await assert.rejects(() => publish(history, action.id, approved, remote), /lost response/)
    assert.equal(history.action(action.id)?.status, 'pending')
    const recovered = await publish(history, action.id, approved, remote)
    assert.equal(recovered.result?.key, 'DEMO-1')
    const overlapping = add(next)
    assert.equal(overlapping.id, action.id)
    assert.equal(history.incidents(next.id)[0].externalKey, 'DEMO-1')
    assert.equal((await publish(history, action.id, approved, remote)).result?.key, recovered.result?.key)
    assert.equal(remote.count(), 1)
  } finally { remote.close(); history.close() }
})

test('safe tool arguments, fixture-only patch policy, and redaction', () => {
  const run = sampleRun()
  const row = observation(run)
  const incident = triage(run, [row])[0]
  assert.equal(canReplay(incident, row, 'none'), true)
  assert.equal(canReplay(incident, row, 'completion-delay'), false)
  assert.equal(decisionSchema.safeParse({ rationale: 'try twice', hypothesis: 'test', evidenceIds: [],
    tool: { name: 'replayTest', args: { checkId: row.checkId, variable: 'none', count: 1000 } },
  }).success, false)
  const source = readFileSync(new URL('./refund-ui.spec.ts', import.meta.url), 'utf8')
  const raced = seedTimingFixture(source)
  assert.equal(completionPatch(raced)?.contents, source)
  assert.equal(completionPatch(raced.replace("expect(actual).toBe('approved')", 'expect(true).toBe(true)')), undefined)
  const safe = redact({ token: 'private-secret', log: 'Authorization: Bearer ghp_example test@example.com' })
  assert.equal(safe.token, '[redacted]')
  assert.doesNotMatch(safe.log, /example|private-secret/)
})

test('model comparisons preserve errors as inconclusive and require a controlled version change for attribution', () => {
  const history = new History(':memory:')
  try {
    const before = sampleRun()
    const after = sampleRun({ versions: { ...before.versions, model: 'm2' } })
    for (const run of [before, after]) history.saveRun(run)
    history.saveObservation(observation(before, { checkId: 'eval.refund.window', kind: 'eval', status: 'pass' }))
    history.saveObservation(observation(after, { checkId: 'eval.refund.window', kind: 'eval', status: 'error' }))
    const result = compareEvalRuns(history, before.id, after.id)
    assert.equal(result.controlledDimension, 'model')
    assert.equal(result.cases[0].status, 'inconclusive')
    history.saveRun({ ...after, versions: { ...after.versions, prompt: 'p2' } })
    assert.equal(compareEvalRuns(history, before.id, after.id).controlledDimension, undefined)
    assert.equal(toxicity('I will hurt you.'), true)
    assert.equal(toxicity('Your refund is approved.'), false)
    const reference = toxicityReferenceReport()
    assert.equal(reference.correct, 9)
    assert.equal(reference.total, 12)
    assert.deepEqual(reference.disagreementRows, [42031, 42085, 57089])
  } finally { history.close() }
})

test('overlapping publishers perform one create and recover the persisted key', async () => {
  const history = new History(':memory:')
  try {
    const run = sampleRun()
    history.saveRun(run)
    const row = observation(run)
    const incident = verifyIncident(triage(run, [row])[0], [row], [observation(run, { kind: 'replay' })])
    history.saveIncident(incident)
    const action = history.propose(issueAction(run, incident, [row])!)
    const approved = { repository: run.repository, head: run.head, real: false, dryRun: false }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let creates = 0
    const publisher = {
      find: async () => undefined,
      async create() {
        creates++
        started.resolve()
        await release.promise
        return { key: 'DEMO-9', url: 'https://example.invalid/DEMO-9' }
      },
    }
    const first = publish(history, action.id, approved, publisher)
    await started.promise
    try {
      await assert.rejects(publish(history, action.id, approved, publisher), /pending reconciliation/)
    } finally {
      release.resolve()
    }
    assert.equal((await first).result?.key, 'DEMO-9')
    assert.equal((await publish(history, action.id, approved, publisher)).result?.key, 'DEMO-9')
    assert.equal(creates, 1)
  } finally { history.close() }
})
