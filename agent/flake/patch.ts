import { z } from 'zod'
import { digest } from '../triage/classify.js'

export const patchFile = 'tests/refund-ui.spec.ts'
export const refundTest = 'ui.refund.outcome'
const ready = "  await expect(outcome).toHaveAttribute('data-response', /ready|error/)"
const wait = "  if (response.ok()) await expect(outcome).toHaveAttribute('data-complete', 'true')"
const read = '  const actual = await outcome.textContent()'
const assertion = "  expect(actual).toBe('approved')"

export function seedTimingFixture(source: string) {
  const context = `${ready}\n${wait}\n${read}`
  if (source.split(context).length !== 2) throw new Error('Cannot seed the race against this test version')
  return source.replace(context, `${ready}\n${read}`)
}

export function completionPatch(source: string) {
  const context = `${ready}\n${read}`
  if (source.split(context).length !== 2 || source.split(assertion).length !== 2) return
  const line = source.slice(0, source.indexOf(context)).split('\n').length
  const diff = [
    `diff --git a/${patchFile} b/${patchFile}`, `--- a/${patchFile}`, `+++ b/${patchFile}`,
    `@@ -${line},2 +${line},3 @@`, ` ${ready}`, `+${wait}`, ` ${read}`, '',
  ].join('\n')
  const after = source.replace(context, `${ready}\n${wait}\n${read}`)
  return { before: digest(source), after: digest(after), diff, contents: after }
}

const cohort = z.object({
  label: z.enum(['before/fast', 'before/slow', 'after/fast', 'after/slow', 'after/broken']),
  pass: z.number().int().nonnegative(), fail: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(), evidence: z.array(z.string()),
})
export const patchSchema = z.object({
  file: z.literal(patchFile),
  before: z.string().regex(/^[a-f0-9]{64}$/),
  after: z.string().regex(/^[a-f0-9]{64}$/),
  diff: z.string().max(1_000),
  source: z.enum(['fixture', 'commit']),
  evidenceUrl: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/).optional(),
  trials: z.array(cohort).length(5).refine(rows => new Set(rows.map(row => row.label)).size === 5 && rows.every(row => {
    const mustFail = row.label === 'before/slow' || row.label === 'after/broken'
    return row.error === 0 && row.evidence.length > 0 && row.pass === (mustFail ? 0 : 2) && row.fail === (mustFail ? 2 : 0)
  }), 'Verification cohorts are incomplete'),
})
