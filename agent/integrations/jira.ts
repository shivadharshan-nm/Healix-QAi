import { z } from 'zod'
import type { Action } from '../workflow/records.js'
import { issueSchema } from '../triage/issues.js'
import { rest, type Transport } from './http.js'
import type { Publisher } from '../workflow/publish.js'

const jiraKey = z.string().regex(/^[A-Z][A-Z0-9]+-\d+$/)
export const jiraConfig = z.object({
  origin: z.string().regex(/^https:\/\/[a-z0-9-]+\.atlassian\.net$/),
  project: z.string().regex(/^[A-Z][A-Z0-9]+$/),
  email: z.email(),
  token: z.string().min(1),
  issueTypeId: z.string().regex(/^\d+$/),
})

export function jiraPublisher(config: z.infer<typeof jiraConfig>, claim: (action: Action) => Promise<boolean>, transport?: Transport): Publisher {
  const { origin, project, email, token, issueTypeId } = jiraConfig.parse(config)
  const request = rest(origin, {
    authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
    accept: 'application/json',
  }, transport)
  const result = (key: string) => {
    if (!key.startsWith(`${project}-`)) throw new Error('Jira issue belongs to another project')
    return { key, url: `${origin}/browse/${key}` }
  }
  return {
    async find(action) {
      const label = z.string().regex(/^qa-[a-f0-9]{32}$/).parse(action.id)
      const response = z.object({ issues: z.array(z.object({ key: jiraKey })), nextPageToken: z.string().optional() }).parse(
        await request('POST', '/rest/api/3/search/jql', {
          jql: `project = "${project}" AND labels = "${label}"`, maxResults: 2, fields: ['labels'],
        }),
      )
      if (response.issues.length > 1 || response.nextPageToken) throw new Error('Multiple Jira issues match this action')
      return response.issues.length ? result(response.issues[0].key) : undefined
    },
    async create(action) {
      const issue = issueSchema.parse(action.payload)
      if (!await claim(action)) throw new Error('Jira action already claimed remotely. Recheck Jira when its index catches up.')
      const sections = [
        `Expected: ${issue.expected.join(' | ')}`, `Actual: ${issue.actual.join(' | ')}`,
        ...issue.reproduction.map((step, index) => `${index + 1}. ${step}`),
        `Commit: ${issue.commit}`, `Environment: ${issue.environment}`,
        ...issue.missing.map(detail => `Missing: ${detail}`),
      ]
      const description = {
        type: 'doc', version: 1, content: [
          ...sections.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
          ...issue.evidence.map(item => ({
            type: 'paragraph',
            content: [{ type: 'text', text: item.id, ...(item.url ? { marks: [{ type: 'link', attrs: { href: item.url } }] } : {}) }],
          })),
        ],
      }
      const { key } = z.object({ key: jiraKey }).parse(await request('POST', '/rest/api/3/issue', {
        fields: { project: { key: project }, issuetype: { id: issueTypeId }, summary: issue.summary, labels: [action.id], description },
      }))
      return result(key)
    },
  }
}
