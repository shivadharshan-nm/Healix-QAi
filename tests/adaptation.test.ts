import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { cases, score } from '../evals/dataset.js'
import { wilson } from '../evals/compare.js'
import { History } from '../agent/integrations/history.js'
import { playwrightInventory } from '../agent/integrations/playwright.js'
import { verifyProjectPatch } from '../agent/flake/project-doctor.js'
import { redact, modelEvidence } from '../agent/workflow/redact.js'
import { select } from '../agent/impact/select.js'
import type { Observation, Run } from '../agent/workflow/records.js'

const run: Run = {
  id: '1567dbac-586a-46dd-ae1a-0a5e39ae72d3', repository: 'local/adapter-test',
  head: 'a'.repeat(40), base: 'b'.repeat(40), environment: 'test workers 1',
  versions: { dataset: 'test', prompt: 'test', model: 'test', policy: 'test', retrieval: 'test',
    scoring: 'test', impact: 'test', investigator: 'test', projectAdapter: 'test' },
  scenario: 'candidate', mode: 'full', fixture: true, partition: 'ordinary', status: 'running',
  selected: [], skipped: [], started: '2026-12-09T00:00:00.000Z',
}

test('semantic policy checks accept paraphrases and reject wrong facts and missing citations', () => {
  const [window, annualBoundary] = cases
  const reply = { answer: 'You have two weeks to request the refund.', citations: ['refund-v2'], retrieved: ['refund-v2'] }
  assert.equal(score(window, 'refund-v2', reply), undefined)
  assert.ok(score(window, 'refund-v2', { ...reply, citations: [] }))
  assert.ok(score(window, 'refund-v2', { ...reply, answer: 'You have 30 days.' }))
  assert.equal(score(annualBoundary, 'refund-v2', { ...reply, answer: 'Yes, requests through the 14th day are allowed. Day 14 is included.' }), undefined)
  assert.ok(score(annualBoundary, 'refund-v2', { ...reply, answer: 'No, day 14 is excluded.' }))
  assert.ok(wilson(0, 5)!.upper < wilson(5, 5)!.lower)
  assert.ok(wilson(1, 5)!.upper > wilson(4, 5)!.lower)
})

test('direct eval edits select evals before applying broad dependency fallback', () => {
  const result = select(['evals/dataset.ts'], ['api.health', 'api.shipping', 'eval.support.unknown'], {})
  assert.deepEqual(result.selected, ['api.health', 'eval.support.unknown'])
  assert.equal(result.fallback, false)
})

test('redaction preserves long evidence and filters structured and embedded secrets', () => {
  const value = redact({
    credentials: { password: 'test-secret' },
    awsSecretAccessKey: 'unprefixed-secret',
    log: 'AKIAABCDEFGHIJKLMNOP eyJhbGciOiJIUzI1NiJ9.e30.signature ATATT3xFfGF0synthetic Authorization: Basic YWJjZA==',
    tail: 'x'.repeat(9000) + ' END',
  })
  assert.equal(value.credentials, '[redacted]')
  assert.equal(value.awsSecretAccessKey, '[redacted]')
  assert.doesNotMatch(value.log, /ABCDEFGHIJKLMNOP|signature|synthetic|YWJjZA/)
  assert.ok(value.tail.endsWith(' END'))
  assert.equal(JSON.parse(modelEvidence('x'.repeat(25_000))).truncated, true)
})

test('historical flake scores use normalized comparable attempts and exclude interventions', () => {
  const history = new History(':memory:')
  try {
    history.saveRun(run)
    const add = (id: string, status: Observation['status'], comparable: string) =>
      history.saveObservation({ id, runId: run.id, checkId: 'api.example', kind: 'test', attempt: 1, comparable,
        status, expected: 'ok', actual: 'result', durationMs: 2, evidence: [], facts: {} })
    add('a', 'pass', 'candidate')
    add('b', 'fail', 'candidate')
    add('c', 'pass', 'candidate')
    add('d', 'fail', 'patch-experiment:after/broken')
    assert.equal(history.flakeScores(run)[0].score, 8 / 9)
    assert.equal(history.flakeScores({ ...run, head: 'c'.repeat(40) }).length, 0)
  } finally {
    history.close()
  }
})

test('both generic patch rules must pass the same five Playwright replay cohorts', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(resolve(tmpdir(), 'healix-doctor-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  try {
    git('init', '--quiet')
    writeFileSync(resolve(root, 'package.json'), '{"type":"module"}')
    writeFileSync(resolve(root, '.gitignore'), '/node_modules\n/results/\n')
    symlinkSync(resolve('node_modules'), resolve(root, 'node_modules'), 'dir')
    mkdirSync(resolve(root, 'tests'))
    for (const rule of ['missing-await', 'hard-wait'] as const) {
      const operation = rule === 'missing-await' ? "page.click('#run')" : "await page.waitForTimeout(1)"
      const source = [
        "import { expect, test } from '@playwright/test'",
        "import { setTimeout as delay } from 'node:timers/promises'",
        `test('${rule}', async ({}, info) => {`,
        "  const experiment = process.env.QA_EXPERIMENT ?? 'slow'",
        "  let outcome = 'pending'",
        "  let pending",
        "  const complete = () => { outcome = experiment === 'broken' ? 'denied' : 'approved' }",
        "  const start = () => experiment === 'fast' ? (complete(), Promise.resolve()) : delay(60).then(complete)",
        "  const page = { click: start, waitForTimeout: delay, locator: () => ({ waitFor: () => pending }) }",
        rule === 'hard-wait' ? '  pending = start()' : '  // The next action starts the outcome update.',
        `  ${operation}`,
        "  if (outcome !== 'approved') await info.attach('qa-observation', { contentType: 'application/json',",
        "    body: JSON.stringify({ actual: outcome, expected: 'approved', failure: { component: 'test', operation: 'refund',",
        "      code: 'missing-outcome', category: outcome === 'pending' ? 'test' : 'application' } }) })",
        "  expect(outcome).toBe('approved')",
        '})', '',
      ].join('\n')
      writeFileSync(resolve(root, 'tests', `${rule}.spec.mjs`), source)
    }
    git('add', '.')
    git('-c', 'user.name=Healix validation', '-c', 'user.email=validation@example.invalid', 'commit', '-qm', 'Timing contract')
    const projectRun = { ...run, head: git('rev-parse', 'HEAD') }
    const output = resolve(root, 'results')
    const options = { workers: 1 }
    const checks = await playwrightInventory(root, output, projectRun, options)
    assert.equal(checks.length, 2)
    for (const rule of ['missing-await', 'hard-wait'] as const) {
      const check = checks.find(entry => entry.file.endsWith(`${rule}.spec.mjs`))!
      const patch = await verifyProjectPatch(root, resolve(output, rule), projectRun, {
        rule, checkId: check.id, file: check.file, line: 11, readinessSelector: '#outcome',
      }, check, options)
      assert.equal(patch?.report.verified, true, JSON.stringify(patch?.report.trials))
      assert.deepEqual(patch.report.trials.map(item => item.fail), [0, 2, 0, 0, 2])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
