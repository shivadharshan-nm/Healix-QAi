import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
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
  title: z.string(),
  tests: z.array(z.object({ repeatEachIndex: z.number().optional(), results: z.array(resultSchema) })),
})
type Suite = { suites?: Suite[]; specs?: z.infer<typeof specSchema>[] }
const suiteSchema: z.ZodType<Suite> = z.lazy(() => z.object({ suites: z.array(suiteSchema).optional(), specs: z.array(specSchema).optional() }))
const reportSchema = z.object({ suites: z.array(suiteSchema).default([]) })

function allSpecs(suite: Suite): z.infer<typeof specSchema>[] {
  return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(allSpecs)]
}

const env = () => Object.fromEntries(
  ['PATH', 'HOME', 'SystemRoot', 'TMPDIR', 'TEMP', 'PLAYWRIGHT_BROWSERS_PATH', 'CI'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]),
)

function launch(root: string, output: string, url: string, run: Run, ids: string[], list = false, repeat = 1) {
  return new Promise<{ code: number | null; error: string; report: string }>((done, reject) => {
    const grep = ids.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    const child = spawn(process.execPath, [
      resolve(root, 'node_modules/@playwright/test/cli.js'), 'test', '--reporter=json', ...(list ? ['--list'] : []), ...(repeat > 1 ? ['--repeat-each', String(repeat)] : []),
      ...(ids.length ? ['--grep', ` (?:${grep})$`] : []),
    ], {
      cwd: root,
      env: { ...env(), QA_TARGET: url, QA_SCENARIO: run.scenario, QA_PLAYWRIGHT_OUTPUT: output },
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

export async function playwrightInventory(root: string, output: string, run: Run) {
  const result = await launch(root, output, 'http://127.0.0.1:1', run, [], true)
  if (result.code !== 0) throw new Error('Playwright inventory failed')
  return allSpecs(reportSchema.parse(JSON.parse(result.report))).map(spec => spec.title)
}

export async function executePlaywright(params: {
  root: string; output: string; url: string; run: Run; ids: string[]; expectedIds?: string[]
  replay?: { attempt: number; comparable: string; repeat?: number }
}) {
  const { root, output, url, run, ids, replay } = params
  mkdirSync(output, { recursive: true })
  const start = performance.now()
  const result = await launch(root, output, url, run, ids, false, replay?.repeat)
  let observations: Observation[] = []
  try {
    const report = reportSchema.parse(JSON.parse(result.report))
    observations = report.suites.flatMap(allSpecs).flatMap(spec => spec.tests.flatMap((test, trialIndex) =>
      test.results.map(item => {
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
          id, runId: run.id, checkId: spec.title, kind: replay ? 'replay' : 'test',
          attempt: replay ? replay.attempt + (test.repeatEachIndex ?? trialIndex) : 1, comparable: replay?.comparable ?? run.scenario,
          status, expected: String(facts.expected ?? 'Playwright assertions pass'),
          actual: String(facts.actual ?? evidence[0].detail), durationMs: item.duration, evidence, facts,
        })
      }),
    ))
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

export const testFile = (root: string, file: string) => readFileSync(resolve(root, file), 'utf8')
