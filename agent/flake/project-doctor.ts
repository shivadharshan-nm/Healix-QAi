import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import type { Run } from '../workflow/records.js'
import type { ProjectAdapter } from '../workflow/adapter.js'
import { assertCheckout } from '../workflow/git.js'
import { executePlaywright, type PlaywrightCheck, type PlaywrightOptions } from '../integrations/playwright.js'
import { observedFailure } from '../triage/classify.js'
import { isolatedCheckout } from './doctor.js'
import { sourcePatch } from './source-rules.js'
import { verifyCohorts } from './cohorts.js'

export async function verifyProjectPatch(
  root: string, output: string, run: Run, recipe: NonNullable<ProjectAdapter['patch']>,
  check: PlaywrightCheck, options: PlaywrightOptions,
) {
  if (check.file !== recipe.file || !check.selector) return
  assertCheckout(root, run.head)
  const checkout = isolatedCheckout(root, output, run, false)
  try {
    const path = resolve(checkout.tree, recipe.file)
    const relativeFile = relative(realpathSync.native(checkout.tree), realpathSync.native(path))
    if (relativeFile === '..' || relativeFile.startsWith(`..${sep}`) || !lstatSync(path).isFile()) return
    const patch = sourcePatch(readFileSync(path, 'utf8'), recipe)
    if (!patch) return
    const result = await verifyCohorts(async label => {
      if (label === 'after/fast') writeFileSync(path, patch.contents)
      const experiment = label.endsWith('broken') ? 'broken' : label.endsWith('fast') ? 'fast' : 'slow'
      const { observations } = await executePlaywright({
        root: checkout.tree, output: resolve(output, label.replace('/', '-')), url: '',
        run, ids: [], selection: [check], expectedIds: [check.id],
        options: { ...options, workers: 1, experiment },
        replay: { attempt: 1, repeat: 2, comparable: `patch-experiment:${label}` },
      })
      return observations.filter(row => row.checkId === check.id)
    }, row => observedFailure(row)?.category === 'test', row => observedFailure(row)?.category === 'application')
    return {
      observations: result.observations,
      report: { verified: result.verified, file: patch.file, diff: patch.diff, trials: result.trials },
    }
  } finally {
    checkout.dispose()
  }
}
