import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { cases, datasetVersion, promptVersion, scoringVersion, toxicityAgreement, toxicReferences } from '../../evals/dataset.js'
import { impactVersion, testMap } from '../impact/map.js'
import { compareSelection, ranking, select, selectionSchema } from '../impact/select.js'
import type { History } from '../integrations/history.js'
import { modelAnswer, openAIProvider } from '../integrations/llm.js'
import { executePlaywright, playwrightInventory } from '../integrations/playwright.js'
import { executeEvals } from '../integrations/promptfoo.js'
import { triage } from '../triage/classify.js'
import { issueAction } from '../triage/issues.js'
import { investigate } from './investigate.js'
import { redact } from './redact.js'
import { modeSchema, type Observation, type Run } from './records.js'
import { writeReport } from './report.js'
import { withDemo } from './server.js'
import { verifyIncident } from './verify.js'
import { isolatedCheckout, verifyTimingPatch } from '../flake/doctor.js'
import { scenarioSchema } from '../../demo-app/server.js'

export const planSchema = z.object({
  repository: z.string(), base: z.string(), head: z.string(), scenario: scenarioSchema, mode: modeSchema,
  model: z.string().min(1), investigator: z.string().min(1).optional(), modelLive: z.boolean(),
  fixture: z.boolean(), partition: z.enum(['ordinary', 'held-out']),
  scope: z.enum(['all', 'tests', 'evals']), paths: z.array(z.string()),
  evidenceUrl: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/).optional(),
  flakeFixture: z.boolean().default(false),
  delay: z.union([z.literal(0), z.literal(700)]).optional(),
})
export type Plan = z.input<typeof planSchema>

export interface Workspace { root: string; output: string; history: History }

export async function startRun(workspace: Workspace, raw: Plan) {
  const cfg = planSchema.parse(raw)
  const run: Run = {
    id: randomUUID(), repository: cfg.repository, base: cfg.base, head: cfg.head,
    environment: `node ${process.version} · ${process.platform} ${process.arch} · chromium`,
    versions: {
      dataset: datasetVersion, prompt: promptVersion, model: cfg.model, policy: cfg.scenario === 'baseline' ? 'refund-v1' : 'refund-v2',
      retrieval: cfg.scenario === 'stale' ? 'refund-v1' : cfg.scenario === 'baseline' ? 'refund-v1' : 'refund-v2',
      scoring: scoringVersion, impact: impactVersion, investigator: cfg.investigator ?? 'fixture-investigator-v1',
    },
    scenario: cfg.scenario, mode: cfg.mode, fixture: cfg.fixture, partition: cfg.partition,
    status: 'running', selected: [], skipped: [], started: new Date().toISOString(),
  }
  workspace.history.saveRun(run)
  workspace.history.checkpoint(run.id, 'plan', cfg)
  return continueRun(workspace, run.id)
}

function errorRow(run: Run, id: string, reason: string): Observation {
  const key = randomUUID()
  const actual = redact(reason)
  return {
    id: key, runId: run.id, checkId: id, attempt: 1, kind: 'test', status: 'error', comparable: run.scenario,
    expected: 'Runner completes', actual, durationMs: 0, facts: {},
    evidence: [{ id: `${key}:runner`, kind: 'runner', detail: actual }],
  }
}

const executionSchema = z.object({ executed: z.array(z.string()), durationMs: z.number() })

export async function continueRun({ root, output, history }: Workspace, id: string) {
  const run = history.run(id)
  if (!run) throw new Error('Run does not exist')
  const cfg = planSchema.parse(history.load(id, 'plan'))
  const privateDir = resolve(output, 'private', id)
  const reports = resolve(output, 'reports')
  const diagnostics: string[] = []
  const previousSelection = history.load(id, 'selection')
  let selection = previousSelection ? selectionSchema.parse(previousSelection) : undefined
  try {
    const inventory = cfg.scope === 'evals' || selection ? [] : await playwrightInventory(root, resolve(privateDir, 'list'), run)
    if (!selection) {
      const drift = cfg.scope !== 'evals' && (new Set(inventory).size !== inventory.length
        || [...inventory].sort().join(',') !== Object.keys(testMap).sort().join(','))
      const ids = [...inventory, ...(cfg.scope !== 'tests' ? cases.map(item => item.id) : [])]
      selection = select(cfg.paths, ids, ranking(history, run.repository), drift)
      run.selected = selection.selected
      run.skipped = selection.skipped
      history.saveRun(run)
      history.checkpoint(id, 'selection', selection)
    }
    const savedExecution = history.load(id, 'execution')
    let execution = savedExecution ? executionSchema.parse(savedExecution) : undefined

    if (run.status === 'running' || (execution && !history.load(id, 'workflowComplete'))) {
      const chatbotProvider = cfg.modelLive ? openAIProvider(cfg.model) : undefined
      const investigator = cfg.investigator ? openAIProvider(cfg.investigator) : undefined
      const answer = chatbotProvider ? modelAnswer(chatbotProvider, run.versions.retrieval === 'refund-v1' ? 'refund-v1' : 'refund-v2') : undefined
      await withDemo(run.scenario, run.versions.model, async url => {
        if (!execution) {
          const executed = run.mode === 'selective' ? run.selected : [...run.selected, ...run.skipped]
          const evalIds = executed.filter(item => item.startsWith('eval.'))
          const testIds = executed.filter(item => !item.startsWith('eval.'))
          const start = performance.now()
          const observations: Observation[] = []
          if (cfg.scope !== 'evals' && (testIds.length || run.mode !== 'selective')) {
            const overlay = cfg.flakeFixture ? isolatedCheckout(root, privateDir, run, true) : undefined
            try {
              const result = await executePlaywright({
                root: overlay?.tree ?? root, output: resolve(privateDir, 'primary'), url, run,
                ids: run.mode === 'selective' && run.skipped.length ? testIds : [], expectedIds: testIds,
              })
              observations.push(...result.observations)
            } finally {
              overlay?.dispose()
            }
          }
          if (evalIds.length) {
            try {
              observations.push(...(await executeEvals(run, url, evalIds, privateDir)).observations)
            } catch (error) {
              observations.push(errorRow(run, 'runner.promptfoo', error instanceof Error ? error.message : 'Promptfoo failed'))
            }
          }
          execution = { executed, durationMs: Math.round(performance.now() - start) }
          history.recordExecution(run.id, observations, execution, cfg.scope)
        }

        const primary = history.observations(id).filter(item => item.kind !== 'replay')
        const budget = { modelCalls: 10, replays: 3 }
        for (const incident of triage(run, primary)) {
          if (history.load(id, `investigated:${incident.fingerprint}`)) continue
          let timing: Awaited<ReturnType<typeof verifyTimingPatch>> | undefined
          const replay = async (row: Observation, variable: 'none' | 'completion-delay') => {
            if (variable === 'completion-delay') {
              timing = await verifyTimingPatch({ root, privateDir, run, incident, fixture: cfg.flakeFixture, replayBudget: 10, evidenceUrl: cfg.evidenceUrl })
              return timing.observations
            }
            const result = row.kind === 'eval' ? await executeEvals(run, url, [row.checkId], privateDir)
              : await executePlaywright({
                root, output: resolve(privateDir, `repeat-${incident.fingerprint}`), url, run, ids: [row.checkId],
                replay: { attempt: row.attempt + 1, comparable: row.comparable, repeat: 2 },
              })
            return result.observations.map(item => ({ ...item, kind: 'replay' as const,
              attempt: row.kind === 'eval' ? item.attempt + cases.find(entry => entry.id === item.checkId)!.trials : item.attempt,
            }))
          }
          const replays = await investigate({ history, run, incident, observations: primary, budget, provider: investigator, replay })
          for (const row of replays) history.saveObservation(row)
          const verified = timing?.incident ?? verifyIncident(incident, primary, replays)
          history.saveIncident(verified)
          const action = timing?.action ?? issueAction(run, verified, primary, cfg.evidenceUrl)
          if (action) history.propose(action)
          history.checkpoint(id, `investigated:${incident.fingerprint}`, true)
        }
      }, answer, cfg.delay)
      const primary = history.observations(id).filter(item => item.kind !== 'replay')
      run.status = primary.some(item => item.status === 'fail') ? 'fail'
        : !primary.length || primary.some(item => item.status === 'error') ? 'error' : 'pass'
      history.saveRun(run)
      history.checkpoint(id, 'workflowComplete', true)
    }
    const coverage = execution ? compareSelection(run, history.observations(id), execution.executed, execution.durationMs) : undefined
    return { run, path: writeReport(history, run, reports, { selection, coverage, toxicity: { correct: toxicityAgreement(), total: toxicReferences.length } }), coverage }
  } catch (error) {
    diagnostics.push(redact(error instanceof Error ? error.message : 'Agent execution error'))
    const priorFailure = history.observations(id).some(item => item.kind !== 'replay' && item.status === 'fail')
    run.status = priorFailure ? 'fail' : 'error'
    history.saveRun(run)
    return { run, path: writeReport(history, run, reports, { selection, diagnostics }), coverage: undefined }
  }
}
