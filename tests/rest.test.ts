import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Action } from '../agent/workflow/records.js'
import { githubApi } from '../agent/integrations/github.js'
import { jiraPublisher } from '../agent/integrations/jira.js'
import type { Transport } from '../agent/integrations/http.js'
import { completionPatch, patchFile, seedTimingFixture } from '../agent/flake/patch.js'

const head = 'a'.repeat(40)
const id = `qa-${'f'.repeat(32)}`
const repo = 'example/support'
const baseAction: Action = {
  id, fingerprint: 'incident', repository: repo, head, runId: randomUUID(),
  operation: 'jira', status: 'proposed', payload: {},
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const fields = (init?: RequestInit) => JSON.parse(String(init?.body ?? '{}'))

test('Jira REST lookup, remote claim and ADF create reconcile one write after a lost response', async () => {
  let key: string | undefined
  let claims = 0
  let writes = 0
  const transport: Transport = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://qa-test.atlassian.net')
    assert.equal(init?.redirect, 'error')
    assert.match(new Headers(init?.headers).get('authorization')!, /^Basic /)
    if (url.pathname.endsWith('/search/jql')) {
      assert.equal(fields(init).jql, `project = "QA" AND labels = "${id}"`)
      return response({ issues: key ? [{ key }] : [] })
    }
    assert.equal(url.pathname, '/rest/api/3/issue')
    assert.equal(writes++, 0)
    const issue = fields(init).fields
    assert.deepEqual(issue.labels, [id])
    assert.equal(issue.description.type, 'doc')
    assert.equal(issue.description.content[0].content[0].text, 'Expected: approved')
    key = 'QA-7'
    throw new Error('network interrupted after write')
  }
  const repo = jiraPublisher({
    origin: 'https://qa-test.atlassian.net', project: 'QA', email: 'agent@example.invalid', token: 'mock',
    issueTypeId: '101',
  }, async () => claims++ === 0, transport)
  const action = { ...baseAction, payload: {
    summary: 'Refund outcome', expected: ['approved'], actual: ['denied'], commit: head,
    environment: 'fixture', reproduction: ['submit a refund'], missing: [], evidence: [],
  } }
  assert.equal(await repo.find(action), undefined)
  await assert.rejects(repo.create(action), /interrupted/)
  assert.deepEqual(await repo.find(action), { key: 'QA-7', url: 'https://qa-test.atlassian.net/browse/QA-7' })
  await assert.rejects(repo.create(action), /already claimed/)
  assert.equal(writes, 1)
})

for (const format of ['SHA-1', 'SHA-256']) {
  test(`GitHub REST verifies and reconciles a draft patch in a ${format} repository`, async () => {
    const length = format === 'SHA-256' ? 64 : 40
    const head = 'a'.repeat(length)
    const parentTree = 'b'.repeat(length)
    const blob = 'c'.repeat(length)
    const tree = 'd'.repeat(length)
    const commit = 'e'.repeat(length)
    const action = { ...baseAction, head }
    const source = readFileSync(new URL('./refund-ui.spec.ts', import.meta.url), 'utf8')
    const raced = seedTimingFixture(source)
    const patch = completionPatch(raced)!
    const trials = (['before/fast', 'before/slow', 'after/fast', 'after/slow', 'after/broken'] as const).map(label => ({
      label, pass: label === 'before/slow' || label === 'after/broken' ? 0 : 2,
      fail: label === 'before/slow' || label === 'after/broken' ? 2 : 0, error: 0, evidence: ['evidence'],
    }))
    const draft: Action = { ...action, operation: 'draft-pr', payload: {
      ...patch, source: 'commit', file: patchFile, trials,
    } }
    let claim = false
    let branch = false
    let pr: { number: number; body: string } | undefined
    let writes = 0
    const api = githubApi({ repository: repo, token: 'mock', baseBranch: 'main' }, async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://api.github.com')
      assert.ok(url.pathname.startsWith(`/repos/${repo}/`))
      const route = url.pathname.slice(`/repos/${repo}`.length)
      const body = fields(init)
      if (route === `/git/commits/${head}`) return response({ sha: head, tree: { sha: parentTree }, parents: [] })
      if (route === `/git/commits/${commit}`) return response({ sha: commit, tree: { sha: tree }, parents: [{ sha: head }] })
      if (route === '/git/ref/heads/main') return response({ object: { sha: head } })
      if (route === `/git/ref/heads/qa-fix/${id}`) return branch ? response({ object: { sha: commit } }) : response({}, 404)
      if (route === `/git/ref/tags/${id}`) return claim ? response({ object: { sha: head } }) : response({}, 404)
      if (route === '/git/refs' && body.ref === `refs/tags/${id}`) {
        if (claim) return response({}, 422)
        claim = true
        return response({})
      }
      if (route === '/git/refs') {
        assert.deepEqual(body, { ref: `refs/heads/qa-fix/${id}`, sha: commit })
        branch = true
        return response({})
      }
      if (route === `/contents/${patchFile}`) {
        assert.equal(url.searchParams.get('ref'), head)
        return response({ content: Buffer.from(raced).toString('base64'), encoding: 'base64' })
      }
      if (route === '/git/blobs') {
        assert.equal(Buffer.from(body.content, 'base64').toString(), source)
        return response({ sha: blob })
      }
      if (route === '/git/trees') {
        assert.equal(body.base_tree, parentTree)
        assert.deepEqual(body.tree.map((item: { path: string; sha: string }) => [item.path, item.sha]), [[patchFile, blob]])
        return response({ sha: tree })
      }
      if (route === '/git/commits') {
        assert.deepEqual(body.parents, [head])
        return response({ sha: commit })
      }
      assert.equal(route, '/pulls')
      if (init?.method === 'GET') return response(pr ? [pr] : [])
      assert.equal(writes++, 0)
      assert.equal(body.draft, true)
      assert.equal(body.base, 'main')
      assert.match(body.body, /after\/broken · 0 passed, 2 failed/)
      pr = { number: 18, body: body.body }
      throw new Error('lost draft response')
    })
    await api.assertCommit(action)
    assert.equal(await api.claimJira(action), true)
    assert.equal(await api.claimJira(action), false)
    await assert.rejects(api.draftPublisher.create({ ...draft, payload: { ...draft.payload, diff: 'tampered patch' } }), /violates/)
    assert.equal(await api.draftPublisher.find(draft), undefined)
    assert.equal((await api.draftPublisher.create(draft)).key, '#18')
    assert.equal((await api.draftPublisher.resume!(draft)).key, '#18')
    assert.equal(writes, 1)
  })
}
