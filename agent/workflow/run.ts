import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { cases, datasetVersion, promptVersion, scoringVersion, toxicityReferenceReport } from '../../evals/dataset.js'
import { impactVersion, testMap } from '../impact/map.js'
import { compareSelection, ranking, select, selectionSchema } from '../impact/select.js'
import type { History } from '../integrations/history.js'
import { modelAnswer, openAIProvider } from '../integrations/llm.js'
import { executePlaywright, playwrightInventory, type PlaywrightCheck, type PlaywrightOptions } from '../integrations/playwright.js'
import { executeEvals } from '../integrations/promptfoo.js'
import { triage } from '../triage/classify.js'
import { issueAction } from '../triage/issues.js'
import { investigate } from './investigate.js'
import { redact } from './redact.js'
import { modeSchema, type Observation, type Run } from './records.js'
import { writeReport } from './report.js'
import { withHealixQaiApp } from './server.js'
import { verifyIncident } from './verify.js'
import { isolatedCheckout, verifyTimingPatch } from '../flake/doctor.js'
import { adapterSchema, projectMap, workerCount } from './adapter.js'
import { verifyProjectPatch } from '../flake/project-doctor.js'
import { scenarioSchema } from '../../healix-qai-app/server.js'

export const planSchema = z.object({
  repository: z.string(), base: z.string(), head: z.string(), scenario: scenarioSchema, mode: modeSchema,
  model: z.string().min(1), investigator: z.string().min(1).optional(), modelLive: z.boolean(),
  fixture: z.boolean(), partition: z.enum(['ordinary', 'held-out']),
  scope: z.enum(['all', 'tests', 'evals']), paths: z.array(z.string()),
  evidenceUrl: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/).optional(),
  adapter: adapterSchema.optional(),
  flakeFixture: z.boolean().default(false),
  delay: z.union([z.literal(0), z.literal(700)]).optional(),
})
export type Plan = z.input<typeof planSchema>

export interface Workspace { root: string; output: string; history: History }

export async function startRun(workspace: Workspace, raw: Plan) {
  const cfg = planSchema.parse(raw)
  const workers = cfg.adapter ? workerCount(cfg.adapter) : undefined
  const run: Run = {
    id: randomUUID(), repository: cfg.repository, base: cfg.base, head: cfg.head,
    environment: `node ${process.version} · ${process.platform} ${process.arch} · ${cfg.adapter ? `Playwright workers ${workers}` : 'chromium'}`,
    versions: {
      dataset: datasetVersion, prompt: promptVersion, model: cfg.model, policy: cfg.scenario === 'baseline' ? 'refund-v1' : 'refund-v2',
      retrieval: cfg.scenario === 'stale' ? 'refund-v1' : cfg.scenario === 'baseline' ? 'refund-v1' : 'refund-v2',
      scoring: scoringVersion, impact: cfg.adapter?.version ?? impactVersion, projectAdapter: cfg.adapter?.version, investigator: cfg.investigator ?? 'fixture-investigator-v1',
    },
    scenario: cfg.scenario, mode: cfg.mode, fixture: cfg.fixture, partition: cfg.partition,
    status: 'running', selected: [], skipped: [], started: new Date().toISOString(),
  }
  workspace.history.saveRun(run)
  workspace.history.checkpoint(run.id, 'plan', cfg)
  if (workers) workspace.history.checkpoint(run.id, 'playwrightWorkers', workers)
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
  const adapter = cfg.adapter
  const runner: PlaywrightOptions | undefined = adapter ? {
    config: adapter.playwrightConfig, workers: z.number().int().positive().parse(history.load(id, 'playwrightWorkers') ?? workerCount(adapter)), passEnvironment: adapter.passEnvironment,
  } : undefined
  const previousSelection = history.load(id, 'selection')
  let selection = previousSelection ? selectionSchema.parse(previousSelection) : undefined
  try {
    let inventory: PlaywrightCheck[] = (history.load(id, 'playwrightInventory') as PlaywrightCheck[] | undefined) ?? []
    if (!selection) {
      inventory = cfg.scope === 'evals' ? [] : await playwrightInventory(root, resolve(privateDir, 'list'), run, runner)
      history.checkpoint(id, 'playwrightInventory', inventory)
      const ids = inventory.map(check => check.id)
      const drift = new Set(ids).size !== ids.length || (adapter
        ? inventory.some(check => !check.selector)
        : cfg.scope !== 'evals' && [...ids].sort().join(',') !== Object.keys(testMap).sort().join(','))
      if (cfg.scope !== 'tests' && !adapter) ids.push(...cases.map(item => item.id))
      selection = select(cfg.paths, ids, ranking(history, run.repository), drift, adapter && projectMap(adapter, inventory))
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
      const execute = async (url: string) => {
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
                ids: !adapter && run.mode === 'selective' && run.skipped.length ? testIds : [], expectedIds: testIds,
                options: runner, selection: adapter && run.mode === 'selective' && run.skipped.length
                  ? inventory.filter(check => testIds.includes(check.id)) : undefined,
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
          const observedDependencies = adapter ? observations.filter(row => !row.checkId.startsWith('runner.')).map(row => row.checkId) : []
          execution = { executed: [...new Set([...executed, ...observedDependencies])], durationMs: Math.round(performance.now() - start) }
          history.recordExecution(run.id, observations, execution, cfg.scope)
        }

        const primary = history.observations(id).filter(item => item.kind !== 'replay')
        const budget = { modelCalls: 10, replays: 3 }
        const flakeScores = history.flakeScores(run)
        for (const incident of triage(run, primary)) {
          const mixed = flakeScores.find(score => primary.some(row =>
            incident.observationIds.includes(row.id) && row.checkId === score.checkId))
          if (mixed) incident.rationale += ` Comparable history includes ${mixed.passes} passes and ${mixed.failures} failures (flake score ${mixed.score.toFixed(2)}).`
          if (history.load(id, `investigated:${incident.fingerprint}`)) continue
          let timing: Awaited<ReturnType<typeof verifyTimingPatch>> | undefined
          const replay = async (row: Observation, variable: 'none' | 'completion-delay') => {
            if (variable === 'completion-delay') {
              timing = await verifyTimingPatch({ root, privateDir, run, incident, fixture: cfg.flakeFixture, replayBudget: 10, evidenceUrl: cfg.evidenceUrl })
              return timing.observations
            }
            if (adapter && !inventory.some(check => check.id === row.checkId && check.selector)) return []
            const result = row.kind === 'eval' ? await executeEvals(run, url, [row.checkId], privateDir)
              : await executePlaywright({
                root, output: resolve(privateDir, `repeat-${incident.fingerprint}`), url, run, ids: adapter ? [] : [row.checkId],
                options: runner, expectedIds: [row.checkId],
                selection: adapter ? inventory.filter(check => check.id === row.checkId && check.selector) : undefined,
                replay: { attempt: row.attempt + 1, comparable: row.comparable, repeat: 2 },
              })
            return result.observations.map(item => ({ ...item, kind: 'replay' as const,
              attempt: row.kind === 'eval' ? item.attempt + cases.find(entry => entry.id === item.checkId)!.trials : item.attempt,
            }))
          }
          const replays = await investigate({ history, run, incident, observations: primary, budget, provider: investigator, replay })
          for (const row of replays) history.saveObservation(row)
          const verified = timing?.incident ?? verifyIncident(incident, primary, replays, adapter ? 'generic' : 'refund')
          history.saveIncident(verified)
          const action = timing?.action ?? issueAction(run, verified, primary, cfg.evidenceUrl)
          if (action) history.propose(action)
          history.checkpoint(id, `investigated:${incident.fingerprint}`, true)
        }
        const recipe = adapter?.patch
        if (recipe && runner && !adapter.baseURL && !history.load(id, 'projectPatch')) {
          const check = inventory.find(item => item.id === recipe.checkId)
          if (check && primary.some(row => row.checkId === check.id && row.status === 'fail')) {
            try {
              const patch = await verifyProjectPatch(root, resolve(privateDir, 'project-patch'), run, recipe, check, runner)
              for (const row of patch?.observations ?? []) history.saveObservation(row)
              if (patch) history.checkpoint(id, 'projectPatch', patch.report)
            } catch (error) {
              diagnostics.push(redact(error instanceof Error ? error.message : 'Project patch verification failed'))
            }
          }
        }
      }
      if (adapter) await execute(adapter.baseURL ?? '')
      else await withHealixQaiApp(run.scenario, run.versions.model, execute, answer, cfg.delay)
      const primary = history.observations(id).filter(item => item.kind !== 'replay')
      run.status = primary.some(item => item.status === 'fail') ? 'fail'
        : !primary.length || primary.some(item => item.status === 'error') ? 'error' : 'pass'
      history.saveRun(run)
      history.checkpoint(id, 'workflowComplete', true)
    }
    const coverage = execution ? compareSelection(run, history.observations(id), execution.executed, execution.durationMs) : undefined
    return { run, path: writeReport(history, run, reports, { selection, coverage, workers: runner?.workers, flakeScores: history.flakeScores(run), projectPatch: history.load(id, 'projectPatch'), diagnostics, toxicity: toxicityReferenceReport() }), coverage }
  } catch (error) {
    diagnostics.push(redact(error instanceof Error ? error.message : 'Agent execution error'))
    const priorFailure = history.observations(id).some(item => item.kind !== 'replay' && item.status === 'fail')
    run.status = priorFailure ? 'fail' : 'error'
    history.saveRun(run)
    return { run, path: writeReport(history, run, reports, { selection, diagnostics }), coverage: undefined }
  }
}
