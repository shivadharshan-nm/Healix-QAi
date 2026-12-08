import { expect, test, type APIRequestContext, type TestInfo } from '@playwright/test'

async function refund(request: APIRequestContext, info: TestInfo, date: string, expected: string) {
  const response = await request.get('/api/refund', { params: { purchased: date } })
  const body = await response.json()
  await info.attach('qa-observation', {
    contentType: 'application/json',
    body: JSON.stringify({ expected, actual: body.outcome ?? body.error, date, status: response.status(), body }),
  })
  expect(response.status()).toBe(200)
  expect(body.outcome).toBe(expected)
}

test('api.refund.boundary', async ({ request }, info) => {
  await refund(request, info, process.env.QA_SCENARIO === 'baseline' ? '2026-04-15' : '2026-05-01', 'approved')
})

test('api.refund.outside', async ({ request }, info) => {
  const date = process.env.QA_SCENARIO === 'baseline' ? '2026-04-14' : '2026-04-30'
  await refund(request, info, date, 'denied')
})

test('api.refund.twenty-days', async ({ request }, info) => {
  await refund(request, info, '2026-04-25', process.env.QA_SCENARIO === 'baseline' ? 'approved' : 'denied')
})
