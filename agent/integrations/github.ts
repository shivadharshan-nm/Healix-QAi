import { z } from 'zod'
import { completionPatch, patchSchema } from '../flake/patch.js'
import type { Action, Result } from '../workflow/records.js'
import { commitSchema, repositorySchema, type Publisher } from '../workflow/publish.js'
import { HttpError, maybe, rest, type Transport } from './http.js'

const shaObject = z.object({ sha: commitSchema })
const refSchema = z.object({ object: shaObject })
const foundPr = z.object({ number: z.number().int().positive(), body: z.string().nullable() })
const branchSchema = z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*$/).refine(value => !value.includes('..') && !value.endsWith('.lock'))

export function githubApi(config: { repository: string; token: string; baseBranch: string }, transport?: Transport) {
  const repository = repositorySchema.parse(config.repository)
  const base = branchSchema.parse(config.baseBranch)
  const request = rest('https://api.github.com', {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${z.string().min(1).parse(config.token)}`,
    'x-github-api-version': '2022-11-28',
  }, transport)
  const route = (path: string) => `/repos/${repository}${path}`
  const lookupRef = (ref: string) => maybe(async () => refSchema.parse(await request('GET', route(`/git/ref/${ref}`))))
  const addRef = async (ref: string, sha: string) => {
    try {
      await request('POST', route('/git/refs'), { ref: `refs/${ref}`, sha })
      return true
    } catch (error) {
      if (error instanceof HttpError && error.status === 422 && await lookupRef(ref)) return false
      throw error
    }
  }
  const validate = (action: Action) => {
    if (action.repository !== repository) throw new Error('GitHub repository mismatch')
    commitSchema.parse(action.head)
    z.string().regex(/^qa-[a-f0-9]{32}$/).parse(action.id)
  }
  const assertCommit = async (action: Action) => {
    validate(action)
    const commit = shaObject.parse(await request('GET', route(`/git/commits/${action.head}`)))
    if (commit.sha !== action.head) throw new Error('GitHub did not resolve the approved commit')
  }
  const claimJira = async (action: Action) => {
    validate(action)
    return addRef(`tags/${action.id}`, action.head)
  }
  const name = (action: Action) => `qa-fix/${action.id}`
  const marker = (action: Action) => `<!-- ${action.id} -->`
  const prResult = (number: number): Result => ({ key: `#${number}`, url: `https://github.com/${repository}/pull/${number}` })
  const find = async (action: Action) => {
    validate(action)
    const query = new URLSearchParams({ head: `${repository.split('/')[0]}:${name(action)}`, state: 'all', per_page: '10' })
    const results = z.array(foundPr).parse(await request('GET', route(`/pulls?${query}`)))
    if (results.length > 1 || results.some(pr => !pr.body?.includes(marker(action)))) throw new Error('Unexpected existing pull request for action branch')
    return results.length ? prResult(results[0].number) : undefined
  }
  const readContent = async (file: string, sha: string) => {
    const content = z.object({ content: z.string(), encoding: z.literal('base64') }).parse(await request('GET',
      route(`/contents/${file}?ref=${commitSchema.parse(sha)}`)))
    return Buffer.from(content.content, 'base64').toString('utf8')
  }
  const readCommit = async (sha: string) => z.object({ sha: commitSchema, tree: shaObject, parents: z.array(shaObject) })
    .parse(await request('GET', route(`/git/commits/${sha}`)))

  const create = async (action: Action) => {
    validate(action)
    const existing = await find(action)
    if (existing) return existing
    const payload = patchSchema.parse(action.payload)
    if (payload.source !== 'commit') throw new Error('Patch must be verified on the approved Git commit')
    if ((await lookupRef(`heads/${base}`))?.object.sha !== action.head) throw new Error('Draft base branch moved beyond the approved commit')
    const before = await readContent(payload.file, action.head)
    const patch = completionPatch(before)
    if (!patch || patch.before !== payload.before || patch.after !== payload.after || patch.diff !== payload.diff) {
      throw new Error('Patch violates the completion-signal-only policy')
    }
    const parent = await readCommit(action.head)
    const blob = shaObject.parse(await request('POST', route('/git/blobs'), {
      content: Buffer.from(patch.contents).toString('base64'), encoding: 'base64',
    }))
    const tree = shaObject.parse(await request('POST', route('/git/trees'), {
      base_tree: parent.tree.sha, tree: [{ path: payload.file, mode: '100644', type: 'blob', sha: blob.sha }],
    }))
    let reference = await lookupRef(`heads/${name(action)}`)
    if (!reference) {
      const commit = shaObject.parse(await request('POST', route('/git/commits'), {
        message: 'Wait for the refund UI completion signal', tree: tree.sha, parents: [action.head],
      }))
      await addRef(`heads/${name(action)}`, commit.sha)
      reference = await lookupRef(`heads/${name(action)}`)
    }
    if (!reference) throw new Error('GitHub did not resolve the draft branch')
    const actual = await readCommit(reference.object.sha)
    if (actual.parents.length !== 1 || actual.parents[0].sha !== action.head || actual.tree.sha !== tree.sha) {
      throw new Error('Existing draft branch has an unexpected parent or tree')
    }
    const body = [
      marker(action), `Verified at \`${action.head}\`. Run \`${action.runId}\`.`, '',
      ...(payload.evidenceUrl ? [`[QA evidence report](${payload.evidenceUrl})`, ''] : []),
      ...payload.trials.map(cohort => `- ${cohort.label} · ${cohort.pass} passed, ${cohort.fail} failed, ${cohort.error} errors. Evidence ${cohort.evidence.join(', ')}`),
      '', '\`\`\`diff', payload.diff, '\`\`\`',
    ].join('\n')
    try {
      const pr = z.object({ number: z.number().int().positive() }).parse(await request('POST', route('/pulls'), {
        title: 'Wait for the refund UI completion signal', head: name(action), base, body, draft: true,
      }))
      return prResult(pr.number)
    } catch (error) {
      const reconciled = await find(action)
      if (reconciled) return reconciled
      throw error
    }
  }
  const draftPublisher: Publisher = { find, create, resume: create }
  return { claimJira, assertCommit, draftPublisher }
}
