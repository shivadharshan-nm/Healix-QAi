import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { z } from 'zod'
import { benchmark, localPlan, localRepository, walkthrough } from '../benchmark/run.js'
import { compareEvalRuns } from '../evals/compare.js'
import { fixtureModels } from '../evals/dataset.js'
import { scenarioSchema } from '../healix-qai-app/server.js'
import { FakePublisher } from './integrations/fake.js'
import { githubApi } from './integrations/github.js'
import { History } from './integrations/history.js'
import { jiraConfig, jiraPublisher } from './integrations/jira.js'
import { readAdapter } from './workflow/adapter.js'
import { assertCheckout, changedPaths, currentHead } from './workflow/git.js'
import { commitSchema, publish, repositorySchema, type Publisher } from './workflow/publish.js'
import { modeSchema } from './workflow/records.js'
import { redactText } from './workflow/redact.js'
import { continueRun, planSchema, startRun, type Workspace } from './workflow/run.js'

const { positionals: [command = 'help'], values } = parseArgs({
  allowPositionals: true,
  options: {
    scenario: { type: 'string' }, mode: { type: 'string' }, path: { type: 'string', multiple: true },
    model: { type: 'string' }, 'live-model': { type: 'boolean' }, investigator: { type: 'string' },
    adapter: { type: 'string' }, 'project-root': { type: 'string' },
    head: { type: 'string' }, base: { type: 'string' }, repository: { type: 'string' },
    output: { type: 'string' }, id: { type: 'string' }, run: { type: 'string' }, baseline: { type: 'string' },
    candidate: { type: 'string' }, 'target-branch': { type: 'string' }, apply: { type: 'boolean' },
    real: { type: 'boolean' }, publishable: { type: 'boolean' }, delay: { type: 'string' },
  },
})
const required = (value: string | undefined, flag: string) => {
  if (!value) throw new Error(`Set ${flag}`)
  return value
}
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2))
const help = `Healix QAi
  walkthrough                                    Three runs with report, Jira and draft PR previews
  checks [--scenario candidate]                   Full Playwright product gate
  evaluate [--model fixture-stable]              Full Promptfoo evaluation
  analyze --base SHA --head SHA --repository OWNER/REPO [--mode shadow|selective|full]
  analyze --adapter FILE --project-root DIR       Analyze another Playwright project
  analyze --path FILE [--scenario stale]         Simulate a fixture PR
  compare --baseline RUN --candidate RUN         Compare evaluation records
  resume --run RUN                               Resume from the persisted execution checkpoint
  publish --id ACTION --repository OWNER/REPO --head SHA [--apply] [--real]
  benchmark                                      Run held-out comparisons and fake recovery
  Use --output DIR to choose a history and report directory. Publication defaults to a dry run.`

async function main(workspace: Workspace) {
  const { root, output, history } = workspace
  if (command === 'walkthrough') return json(await walkthrough(workspace))
  if (command === 'demo') return json(await walkthrough(workspace, 'local/refund-demo'))
  if (command === 'benchmark') return json(await benchmark(workspace))
  if (command === 'compare') return json(compareEvalRuns(history, required(values.baseline, '--baseline'), required(values.candidate, '--candidate')))
  if (command === 'publish') {
    const id = required(values.id, '--id')
    const repository = repositorySchema.parse(required(values.repository, '--repository'))
    const head = required(values.head, '--head')
    const action = history.action(id)
    if (!action) throw new Error('Unknown action')
    let publisher: Publisher | undefined
    let fake: FakePublisher | undefined
    try {
      if (values.apply && values.real) {
        if (process.env.QA_TRUSTED_PUBLISH !== '1') throw new Error('Real publication requires QA_TRUSTED_PUBLISH=1 in the trusted publisher')
        if (process.env.QA_PUBLISH_REPOSITORY !== repository || process.env.QA_PUBLISH_HEAD !== head) {
          throw new Error('Trusted publisher approval does not match the selected repository and head')
        }
        if (action.repository !== repository || action.head !== head || history.run(action.runId)?.fixture !== false) {
          throw new Error('Real publication requires a matching non-fixture action')
        }
        const github = githubApi({ repository, token: required(process.env.QA_GITHUB_TOKEN, 'QA_GITHUB_TOKEN'),
          baseBranch: values['target-branch'] ?? process.env.QA_TARGET_BRANCH ?? 'main' })
        await github.assertCommit(action)
        publisher = action.operation === 'draft-pr' ? github.draftPublisher : jiraPublisher(jiraConfig.parse({
          origin: process.env.QA_JIRA_ORIGIN, project: process.env.QA_JIRA_PROJECT, email: process.env.QA_JIRA_EMAIL,
          token: process.env.QA_JIRA_TOKEN, issueTypeId: process.env.QA_JIRA_ISSUE_TYPE_ID,
        }), github.claimJira)
      } else if (values.apply) {
        fake = new FakePublisher(resolve(output, 'fake-remote.sqlite'))
        publisher = fake
      }
      const result = await publish(history, id, { repository, head, dryRun: !values.apply, real: !!values.real }, publisher)
      return json({ mode: !values.apply ? 'dry-run' : values.real ? 'real' : 'fake', action: result })
    } finally {
      fake?.close()
    }
  }

  if (command === 'resume') {
    const id = z.uuid().parse(required(values.run, '--run'))
    const previous = history.run(id)
    if (!previous) throw new Error('Unknown run')
    const plan = planSchema.parse(history.load(id, 'plan'))
    if (!previous.fixture || (plan.adapter && !history.load(id, 'workflowComplete'))) assertCheckout(root, previous.head)
    if (previous.fixture && previous.status === 'running' && previous.head !== currentHead(root)) throw new Error('Restore the original checkout before resuming')
    if (plan.modelLive && !process.env.OPENAI_API_KEY && previous.status === 'running') throw new Error('Restore the configured model credentials before resuming')
    const result = await continueRun(workspace, id)
    json(result)
    process.exitCode = result.run.status === 'pass' ? 0 : 1
    return
  }

  if (!['analyze', 'evaluate', 'checks'].includes(command)) throw new Error(help)
  const adapter = values.adapter ? readAdapter(values.adapter) : undefined
  if (adapter && command !== 'analyze' && command !== 'checks') throw new Error('Use the project adapter with analyze or checks')
  if (values['project-root'] && !adapter) throw new Error('--project-root requires --adapter')
  if (adapter && (values.scenario || values.delay || values['live-model'])) throw new Error('Fixture controls are unavailable with a project adapter')
  const repository = repositorySchema.parse(adapter
    ? required(values.repository, '--repository')
    : values.repository ?? process.env.GITHUB_REPOSITORY ?? localRepository)
  let paths = values.path ?? []
  const scenario = scenarioSchema.parse(values.scenario ?? 'candidate')
  let base = currentHead(root)
  let head = base
  const hasRefs = values.base !== undefined || values.head !== undefined
  if (hasRefs) {
    base = commitSchema.parse(required(values.base, '--base'))
    head = commitSchema.parse(required(values.head, '--head'))
    assertCheckout(root, head)
    paths = changedPaths(root, base, head)
  } else if (command === 'analyze' && !paths.length) throw new Error('Supply a Git range or use --path for a fixture changeset')
  if (values.publishable && (!hasRefs || scenario !== 'candidate' || command !== 'analyze' || !values.repository)) {
    throw new Error('Publishable plans require analyze, an explicit repository, an exact Git range and the standard candidate app')
  }
  const model = values['live-model'] ? required(values.model, '--model') : z.enum(fixtureModels).parse(values.model ?? 'fixture-stable')
  const result = await startRun(workspace, {
    ...localPlan(workspace), repository, base, head, scenario, paths,
    fixture: !values.publishable, model, modelLive: !!values['live-model'], investigator: values.investigator,
    adapter, scope: adapter || command === 'checks' ? 'tests' : command === 'evaluate' ? 'evals' : 'all',
    mode: command === 'analyze' ? modeSchema.parse(values.mode ?? 'shadow') : 'full',
    delay: values.delay === undefined ? undefined : z.union([z.literal(0), z.literal(700)]).parse(Number(values.delay)),
    evidenceUrl: process.env.QA_EVIDENCE_URL,
  })
  json(result)
  process.exitCode = result.run.status === 'pass' ? 0 : 1
}

if (command === 'help') console.log(help)
else {
  const output = resolve(values.output ?? '.qa')
  const history = new History(resolve(output, 'history.sqlite'))
  try {
    await main({ root: resolve(values['project-root'] ?? process.cwd()), output, history })
  } catch (error) {
    console.error(redactText(error instanceof Error ? error.message : 'QA agent failed'))
    process.exitCode = 1
  } finally {
    history.close()
  }
}
