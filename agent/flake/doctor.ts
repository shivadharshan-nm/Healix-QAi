import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Action, Incident, Observation, Run } from '../workflow/records.js'
import { executePlaywright } from '../integrations/playwright.js'
import { withHealixQaiApp } from '../workflow/server.js'
import { completionPatch, patchFile, patchSchema, refundTest, seedTimingFixture } from './patch.js'
import { digest } from '../triage/classify.js'

export function isolatedCheckout(root: string, folder: string, run: Run, fixture: boolean) {
  mkdirSync(folder, { recursive: true })
  const tree = mkdtempSync(resolve(folder, 'checkout-'))
  try {
    if (run.fixture && run.head === 'working-tree') {
      for (const path of ['package.json', 'tsconfig.json', 'playwright.config.ts', 'tests', 'healix-qai-app']) {
        cpSync(resolve(root, path), resolve(tree, path), { recursive: true })
      }
    } else {
      const archive = execFileSync('git', ['archive', '--format=tar', run.head], { cwd: root, maxBuffer: 20_000_000 })
      execFileSync('tar', ['-xf', '-'], { cwd: tree, input: archive })
    }
    symlinkSync(resolve(root, 'node_modules'), resolve(tree, 'node_modules'), 'dir')
    if (fixture) {
      const path = resolve(tree, patchFile)
      writeFileSync(path, seedTimingFixture(readFileSync(path, 'utf8')))
    }
    return { tree, dispose: () => rmSync(tree, { recursive: true, force: true }) }
  } catch (error) {
    rmSync(tree, { recursive: true, force: true })
    throw error
  }
}

export async function verifyTimingPatch(context: {
  root: string; privateDir: string; run: Run; incident: Incident; fixture: boolean; replayBudget: number; evidenceUrl?: string
}) {
  const { root, privateDir, run, incident, fixture } = context
  if ((run.scenario !== 'slow' && run.scenario !== 'candidate') || incident.title !== 'refund-ui-before-completion'
    || context.replayBudget < 10) return { incident, observations: [] as Observation[] }
  const checkout = isolatedCheckout(root, privateDir, run, fixture)
  const observations: Observation[] = []
  try {
    const file = resolve(checkout.tree, patchFile)
    const patch = completionPatch(readFileSync(file, 'utf8'))
    if (!patch) return { incident, observations }
    const labels = ['before/fast', 'before/slow', 'after/fast', 'after/slow', 'after/broken'] as const
    const trials = []
    const groups = new Map<string, Observation[]>()
    for (const label of labels) {
      if (label === 'after/fast') writeFileSync(file, patch.contents)
      const broken = label.endsWith('broken')
      const delay = label.endsWith('fast') ? 0 : 700
      const cohortRun: Run = { ...run, scenario: broken ? 'product' : 'candidate' }
      const result = await withHealixQaiApp(cohortRun.scenario, run.versions.model, url => executePlaywright({
        root: checkout.tree, output: resolve(privateDir, label.replace('/', '-')), url,
        run: cohortRun, ids: [refundTest],
        replay: { attempt: 1, repeat: 2, comparable: `completion-delay=${delay}; ${label}` },
      }), undefined, delay)
      const rows = result.observations
      groups.set(label, rows)
      observations.push(...rows)
      trials.push({
        label, pass: rows.filter(row => row.status === 'pass').length, fail: rows.filter(row => row.status === 'fail').length,
        error: rows.filter(row => row.status === 'error').length, evidence: rows.flatMap(row => row.evidence.map(item => item.id)),
      })
    }
    const satisfies = (label: string, predicate: (row: Observation) => boolean) => {
      const rows = groups.get(label) ?? []
      return rows.length === 2 && rows.every(predicate)
    }
    const pass = (row: Observation) => row.status === 'pass' && row.actual === 'approved' && row.facts.signal === 'true'
    const verified = satisfies('before/fast', pass) &&
      satisfies('before/slow', row => row.status === 'fail' && row.actual === 'Processing' && row.facts.signal === 'false') &&
      satisfies('after/fast', pass) && satisfies('after/slow', pass) &&
      satisfies('after/broken', row => row.status === 'fail' && row.expected === 'approved' && row.actual === 'denied'
        && row.facts.signal === 'true' && row.facts.status === 200)
    if (!verified) return { incident, observations }
    const payload = patchSchema.parse({
      before: patch.before, after: patch.after, diff: patch.diff,
      file: patchFile, source: fixture ? 'fixture' : 'commit', trials, evidenceUrl: context.evidenceUrl,
    })
    const action: Action = {
      id: `qa-${digest(`draft-pr:${run.repository}:${run.head}:${incident.fingerprint}:${patch.after}`).slice(0, 32)}`,
      operation: 'draft-pr', runId: run.id, repository: run.repository, head: run.head,
      fingerprint: incident.fingerprint, status: 'proposed', payload,
    }
    const confirmed: Incident = {
      ...incident, confidence: 'confirmed', verification: 'verified',
      rationale: 'The early read failed only under controlled delay. Waiting for the completion signal passed both delay conditions. The original approval assertion failed on both broken-app trials.',
      observationIds: [...incident.observationIds, ...observations.map(row => row.id)],
      evidenceIds: [...incident.evidenceIds, ...observations.flatMap(row => row.evidence.map(item => item.id))],
    }
    return { incident: confirmed, observations, action }
  } finally {
    checkout.dispose()
  }
}
