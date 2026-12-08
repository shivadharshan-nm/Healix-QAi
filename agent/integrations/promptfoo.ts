import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { z } from 'zod'
import { cases, expectedAnswer, responseMeaning, score } from '../../evals/dataset.js'
import type { PolicyId } from '../../healix-qai-app/policy.js'
import type { Observation, Run } from '../workflow/records.js'
import { redact } from '../workflow/redact.js'

const answerSchema = z.object({ answer: z.string(), citations: z.array(z.string()), retrieved: z.array(z.string()) })

export async function executeEvals(run: Run, url: string, ids: string[], privateDir: string) {
  const config = resolve(privateDir, 'promptfoo')
  mkdirSync(config, { recursive: true })
  return new Promise<{ observations: Observation[]; durationMs: number }>((done, reject) => {
    const child = spawn(process.execPath, [
      '--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), '--eval-worker',
    ], {
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        PROMPTFOO_CONFIG_DIR: config, PROMPTFOO_DISABLE_TELEMETRY: '1', PROMPTFOO_DISABLE_UPDATE: '1',
      },
      timeout: 270_000,
    })
    let output = ''
    let errors = ''
    child.stdout.setEncoding('utf8').on('data', value => { output += value })
    child.stderr.setEncoding('utf8').on('data', value => { errors += value })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(redact(errors) || `Evaluator process exit status ${code}`))
      try {
        done(JSON.parse(output.trim().split('\n').at(-1)!))
      } catch {
        reject(new Error('Evaluator process did not return a valid report'))
      }
    })
    child.stdin.end(JSON.stringify({ run, url, ids }))
  })
}

async function evaluateInProcess(run: Run, url: string, ids: string[]) {
  const selected = cases.filter(item => ids.includes(item.id))
  if (!selected.length) return { observations: [], durationMs: 0 }
  const start = performance.now()
  const { evaluate, ResultFailureReason } = await import('promptfoo')
  const policy = run.versions.policy as PolicyId
  const result = await evaluate({
    writeLatestResults: false,
    sharing: false,
    prompts: ['{{question}}'],
    providers: [{
      id: () => run.versions.model,
      async callApi(question: string) {
        try {
          const response = await fetch(`${url}/api/chat?${new URLSearchParams({ question })}`, { signal: AbortSignal.timeout(25_000) })
          if (!response.ok) return { error: `Chat endpoint returned ${response.status}` }
          return { output: JSON.stringify(answerSchema.parse(await response.json())) }
        } catch {
          return { error: 'Chat transport or output schema error' }
        }
      },
    }],
    tests: selected.flatMap(test => Array.from({ length: test.trials }, (_, trial) => ({
      description: `${test.id}/${trial + 1}`,
      vars: { question: test.question, check: test.id, attempt: trial + 1 },
      assert: [{
        type: 'javascript' as const,
        value: (output: unknown) => {
          const parsed = answerSchema.parse(JSON.parse(String(output)))
          const failure = score(test, policy, parsed)
          return { pass: !failure, score: failure ? 0 : 1, reason: failure ?? 'Support rubric passed' }
        },
      }],
    }))),
  }, { cache: false, maxConcurrency: 1, silent: true, showProgressBar: false, maxEvalTimeMs: 240_000 })
  const summary = await result.toEvaluateSummary()
  const observed = summary.results.map(row => {
    const test = selected.find(item => item.id === row.testCase.vars?.check)
    if (!test) throw new Error('Promptfoo result has an unknown test ID')
    const parsed = answerSchema.safeParse(row.response?.output ? JSON.parse(String(row.response.output)) : undefined)
    const id = randomUUID()
    const status = !parsed.success || row.failureReason === ResultFailureReason.ERROR || (!row.success && !row.gradingResult) ? 'error' : row.success ? 'pass' : 'fail'
    const expected = expectedAnswer(test, policy)
    const actual = status === 'error' ? String(row.error ?? row.gradingResult?.reason ?? 'Promptfoo provider or assertion error') : parsed.data!.answer
    const detail = parsed.success
      ? JSON.stringify({ expected, ...parsed.data, grading: row.gradingResult?.reason, rubric: run.versions.scoring })
      : actual
    return redact<Observation>({
      id, runId: run.id, checkId: test.id, kind: 'eval', status, attempt: Number(row.testCase.vars?.attempt),
      comparable: run.versions.dataset, expected, actual, durationMs: row.latencyMs ?? 0,
      facts: parsed.success ? { ...parsed.data, expectedPolicy: policy, responseSignature: responseMeaning(test, parsed.data).signature } : {},
      evidence: [{ id: `${id}:promptfoo`, kind: 'promptfoo', detail }],
    })
  })
  for (const test of selected) {
    const attempts = observed.filter(row => row.checkId === test.id)
    const scored = attempts.filter(row => row.status !== 'error')
    const signatures = new Map<unknown, number>()
    for (const row of scored) {
      const signature = row.facts.responseSignature
      signatures.set(signature, (signatures.get(signature) ?? 0) + 1)
    }
    if (scored.length > 1) {
      const agreement = Math.max(...signatures.values()) / scored.length
      const first = scored[0]
      first.facts.consistency = { agreement, scored: scored.length, distinct: signatures.size }
      first.evidence.push({ id: `${first.id}:consistency`, kind: 'consistency',
        detail: `Semantic agreement ${Math.round(agreement * 100)}% across ${scored.length} scored trials. Individual grades are recorded separately.` })
    }
    for (let attempt = 1; attempt <= test.trials; attempt++) {
      if (attempts.some(row => row.attempt === attempt)) continue
      const id = randomUUID()
      observed.push({
        id, runId: run.id, checkId: test.id, kind: 'eval', attempt, comparable: run.versions.dataset,
        status: 'error', expected: expectedAnswer(test, policy), actual: 'Missing Promptfoo result', durationMs: 0,
        evidence: [{ id: `${id}:missing`, kind: 'runner', detail: 'No evaluation row was returned for this trial.' }], facts: {},
      })
    }
  }
  return { observations: observed, durationMs: Math.round(performance.now() - start) }
}

if (process.argv[2] === '--eval-worker') {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const { run, url, ids } = JSON.parse(input) as { run: Run; url: string; ids: string[] }
  console.log(JSON.stringify(await evaluateInProcess(run, url, ids)))
}
