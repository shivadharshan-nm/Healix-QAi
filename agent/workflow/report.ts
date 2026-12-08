import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { History } from '../integrations/history.js'
import type { Selection } from '../impact/select.js'
import type { compareSelection } from '../impact/select.js'
import { redact } from './redact.js'
import type { Run } from './records.js'

const md = (value: string) => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!)
  .replace(/[\\`*_[\]#|]/g, '\\$&').replace(/[\r\n]+/g, ' ')

export function writeReport(history: History, run: Run, folder: string, details: {
  projectPatch?: unknown
  workers?: number
  flakeScores?: ReturnType<History['flakeScores']>
  selection?: Selection
  coverage?: ReturnType<typeof compareSelection>
  toxicity?: { correct: number; total: number }
  diagnostics?: string[]
} = {}) {
  const path = join(folder, run.id)
  mkdirSync(path, { recursive: true })
  const observations = history.observations(run.id)
  const incidents = history.incidents(run.id)
  const actions = history.actions(run.id)
  const decisions = history.decisions(run.id)
  writeFileSync(join(path, 'report.json'), JSON.stringify(redact({ run, ...details, observations, incidents, actions, decisions }), null, 2))
  const counts = observations.filter(item => item.kind !== 'replay')
  const { selection, coverage, diagnostics } = details
  const report = [
    '# Healix QAi release report', '', `Run ${run.id} · ${run.status.toUpperCase()} · ${run.versions.projectAdapter ? 'external project' : run.fixture ? 'fixture' : 'configured checkout'} · ${run.mode}`,
    '', `Commit range ${md(run.base)} → ${md(run.head)}`, '', `Environment ${md(run.environment)}`,
    '', `Primary results · ${counts.filter(item => item.status === 'pass').length} passed · ${counts.filter(item => item.status === 'fail').length} failed · ${counts.filter(item => item.status === 'error').length} errors`,
    '', `Selected · ${run.selected.map(md).join(', ') || 'none'}`, `\nSkipped by proposal · ${run.skipped.map(md).join(', ') || 'none'}`,
    ...(selection ? [
      '', `Risk · ${selection.risk}. ${selection.factors.map(md).join('. ')}`,
      '', ...Object.entries(selection.reasons).map(([id, reason]) => `- ${md(id)} · ${md(reason)}`),
    ] : []),
    ...(details.workers ? ['', `Playwright workers · ${details.workers}`] : []),
    ...(coverage ? [
      '', `Execution · ${coverage.executed.length} checks · ${coverage.durationMs} ms`,
      '', `Missed regressions in the proposal · ${coverage.missed?.map(md).join(', ') || (coverage.missed ? 'none observed' : 'full suite unobserved')}`,
    ] : []),
    ...(details.flakeScores?.length ? ['', '## Mixed outcomes on comparable runs', '',
      ...details.flakeScores.map(score => `- ${md(score.checkId)} · ${score.passes} passes and ${score.failures} failures · score ${score.score.toFixed(2)}`),
    ] : []),
    '', '## Incidents', '',
    ...incidents.map(item => `- **${item.cause}** · ${md(item.title)} · ${item.verification}. ${md(item.rationale)} Evidence ${item.evidenceIds.map(md).join(', ')}.`),
    '', '## Failing primary observations', '',
    ...counts.filter(row => row.status !== 'pass').map(row =>
      `- ${md(row.checkId)} · ${row.status}. Expected ${md(row.expected).slice(0, 200)}. Observed ${md(row.actual).slice(0, 300)}.`),
    '', '## Follow-up actions', '',
    ...actions.map(item => `- ${item.operation} · \`${item.id}\` · ${item.status}${item.result ? ` · ${md(item.result.key)}` : ''}`),
    ...(diagnostics?.length ? ['', '## Agent diagnostics', '', ...diagnostics.map(item => `- ${md(item)}`)] : []),
    '', 'See report.json for observations, redacted evidence, decisions, and action previews.', '',
  ]
  writeFileSync(join(path, 'report.md'), redact(report).join('\n'))
  return path
}
