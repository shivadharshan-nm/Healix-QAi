import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, relative, isAbsolute, sep, basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import type { Observation, Run } from '../workflow/records.js'
import { redact } from '../workflow/redact.js'

const attachmentSchema = z.object({ name: z.string(), path: z.string().optional(), body: z.string().optional() })
const resultSchema = z.object({
  status: z.string(),
  duration: z.number(),
  attachments: z.array(attachmentSchema).default([]),
  errors: z.array(z.object({ message: z.string().optional() })).default([]),
})
const specSchema = z.object({
  title: z.string(), file: z.string().default(''),
  tests: z.array(z.object({ repeatEachIndex: z.number().optional(), projectName: z.string().default(''), results: z.array(resultSchema) })),
})
type Suite = { title?: string; suites?: Suite[]; specs?: z.infer<typeof specSchema>[] }
const suiteSchema: z.ZodType<Suite> = z.lazy(() => z.object({ title: z.string().optional(), suites: z.array(suiteSchema).optional(), specs: z.array(specSchema).optional() }))
const reportSchema = z.object({ config: z.object({ rootDir: z.string() }).optional(), suites: z.array(suiteSchema).default([]) })

export interface PlaywrightCheck { id: string; file: string; selector?: string }
export interface PlaywrightOptions {
  config?: string
  workers?: number
  experiment?: 'fast' | 'slow' | 'broken'
  passEnvironment?: string[]
}

function listed(report: z.infer<typeof reportSchema>, root: string, external: boolean) {
  const projectRoot = external ? realpathSync.native(root) : root
  const configRoot = external && report.config ? realpathSync.native(report.config.rootDir) : projectRoot
  function visit(suite: Suite, titles: string[], fileSuite = false): Array<PlaywrightCheck & { results: z.infer<typeof resultSchema>[]; attempt: number }> {
    const chain = fileSuite ? titles : [...titles, suite.title ?? '']
    return [
      ...(suite.specs ?? []).flatMap(spec => spec.tests.map((entry, index) => {
        const parts = [`[${entry.projectName}]`, spec.file, ...chain, spec.title]
        const selector = parts.join(' › ')
        const file = external ? relative(projectRoot, resolve(configRoot, spec.file)).split(sep).join('/') : spec.file
        return {
          id: external ? [parts[0], file, ...parts.slice(2)].join(' › ') : spec.title, file,
          selector: parts.some(part => /[›\r\n]/.test(part) || part !== part.trim()) ? undefined : selector,
          results: entry.results, attempt: entry.repeatEachIndex ?? index,
        }
      })),
      ...(suite.suites ?? []).flatMap(child => visit(child, chain)),
    ]
  }
  return report.suites.flatMap(suite => visit(suite, [], true))
}

const env = (allowed: string[]) => Object.fromEntries(
  ['PATH', 'HOME', 'SystemRoot', 'TMPDIR', 'TEMP', 'PLAYWRIGHT_BROWSERS_PATH', 'CI', ...allowed].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]),
)

function launch(root: string, output: string, url: string, run: Run, ids: string[], list = false, repeat = 1, options?: PlaywrightOptions, selection?: PlaywrightCheck[]) {
  return new Promise<{ code: number | null; error: string; report: string }>((done, reject) => {
    const grep = ids.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    const testList = selection?.length ? resolve(output, 'agent-test-list.txt') : undefined
    if (testList) writeFileSync(testList, selection!.map(item => item.selector).join('\n'))
    const playwright = createRequire(resolve(root, 'package.json')).resolve('@playwright/test/cli')
    const child = spawn(process.execPath, [
      playwright, 'test', '--reporter=json',
      ...(options?.config ? ['--config', options.config] : []),
      ...(options?.workers && !list ? ['--workers', String(options.workers)] : []),
      ...(options ? ['--output', resolve(output, 'playwright')] : []),
      ...(testList ? ['--test-list', testList] : []), ...(list ? ['--list'] : []), ...(repeat > 1 ? ['--repeat-each', String(repeat)] : []),
      ...(ids.length && !testList ? ['--grep', ` (?:${grep})$`] : []),
    ], {
      cwd: root,
      env: { ...env(options?.passEnvironment ?? []), ...(url ? { QA_TARGET: url } : {}), QA_SCENARIO: run.scenario, QA_PLAYWRIGHT_OUTPUT: output, ...(options?.experiment ? { QA_EXPERIMENT: options.experiment } : {}) },
      timeout: 60_000,
    })
    let report = ''
    let error = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { report += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk })
    child.on('error', reject)
    child.on('close', code => done({ code, error, report }))
  })
}

function inside(root: string, location: string) {
  const path = relative(root, location)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

export async function playwrightInventory(root: string, output: string, run: Run, options?: PlaywrightOptions) {
  const result = await launch(root, output, '', run, [], true, 1, options)
  if (result.code !== 0) throw new Error('Playwright inventory failed')
  return listed(reportSchema.parse(JSON.parse(result.report)), root, !!options)
    .map(({ id, file, selector }) => ({ id, file, selector }))
}

export async function executePlaywright(params: {
  root: string; output: string; url: string; run: Run; ids: string[]; expectedIds?: string[]
  options?: PlaywrightOptions; selection?: PlaywrightCheck[]
  replay?: { attempt: number; comparable: string; repeat?: number }
}) {
  const { root, output, url, run, ids, replay } = params
  mkdirSync(output, { recursive: true })
  const start = performance.now()
  const result = await launch(root, output, url, run, ids, false, replay?.repeat, params.options, params.selection)
  let observations: Observation[] = []
  try {
    const report = reportSchema.parse(JSON.parse(result.report))
    observations = listed(report, root, !!params.options).flatMap(check =>
      check.results.map(item => {
        const id = randomUUID()
        const attachment = item.attachments.find(file => file.name === 'qa-observation' && file.body)
        const facts = attachment?.body ? z.record(z.string(), z.unknown()).parse(
          JSON.parse(Buffer.from(attachment.body, 'base64').toString()),
        ) : {}
        const evidence = [{ id: `${id}:assertion`, kind: 'assertion', detail: item.errors.map(entry => entry.message).join('\n') || 'Playwright assertion passed' }]
        if (attachment) evidence.push({ id: `${id}:facts`, kind: 'network-or-console', detail: JSON.stringify(redact(facts)) })
        for (const file of item.attachments) {
          if (file.path && inside(output, file.path) && ['trace', 'screenshot'].includes(file.name)) {
            evidence.push({ id: `${id}:${file.name}`, kind: file.name, detail: `Private local artifact ${basename(output)}/${relative(output, file.path)}` })
          }
        }
        const status = item.status === 'passed' ? 'pass' : item.status === 'failed' || item.status === 'timedOut' ? 'fail' : 'error'
        return redact<Observation>({
          id, runId: run.id, checkId: check.id, kind: replay ? 'replay' : 'test',
          attempt: replay ? replay.attempt + check.attempt : 1, comparable: replay?.comparable ?? run.scenario,
          status, expected: String(facts.expected ?? 'Playwright assertions pass'),
          actual: String(facts.actual ?? evidence[0].detail), durationMs: item.duration, evidence, facts: { ...facts, ...(check.file ? { file: check.file } : {}) },
        })
      }),
    )
  } catch {
    // A malformed or absent report is a runner error. Preserve its non-passing status.
  }
  const observed = new Set(observations.map(item => item.checkId))
  const missing = (params.expectedIds ?? ids).filter(id => !observed.has(id))
  if (missing.length || observations.length === 0 || (result.code !== 0 && observations.every(item => item.status === 'pass'))) {
    const id = randomUUID()
    const actual = missing.length ? `Missing Playwright results for ${missing.join(', ')}` : `Playwright exit status ${result.code}`
    observations.push(redact({
      id, runId: run.id, checkId: 'runner.playwright', kind: replay ? 'replay' : 'test', attempt: replay?.attempt ?? 1,
      comparable: replay?.comparable ?? run.scenario, status: 'error', expected: 'Complete Playwright report',
      actual, durationMs: 0, evidence: [{ id: `${id}:runner`, kind: 'runner', detail: result.error || actual }], facts: {},
    }))
  }
  return { observations, durationMs: Math.round(performance.now() - start) }
}
