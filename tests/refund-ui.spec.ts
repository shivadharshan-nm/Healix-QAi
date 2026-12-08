import { expect, test } from '@playwright/test'

test('ui.refund.outcome', async ({ page }, testInfo) => {
  const events: string[] = []
  page.on('console', message => events.push(message.text()))
  await page.goto('/')
  const started = Date.now()
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/refund'),
    page.getByRole('button', { name: 'Request refund' }).click(),
  ])
  const outcome = page.getByRole('status')
  await expect(outcome).toHaveAttribute('data-response', /ready|error/)
  if (response.ok()) await expect(outcome).toHaveAttribute('data-complete', 'true')
  const actual = await outcome.textContent()
  await testInfo.attach('qa-observation', {
    contentType: 'application/json',
    body: JSON.stringify({
      expected: 'approved', actual, events, signal: await outcome.getAttribute('data-complete'),
      status: response.status(), body: await response.json(), elapsedMs: Date.now() - started,
    }),
  })
  expect(response.status()).toBe(200)
  expect(actual).toBe('approved')
})

test('ui.refund.outside', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.getByLabel('Purchase date').fill(process.env.QA_SCENARIO === 'baseline' ? '2026-04-14' : '2026-04-30')
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/refund'),
    page.getByRole('button', { name: 'Request refund' }).click(),
  ])
  const outcome = page.getByRole('status')
  if (response.ok()) await expect(outcome).toHaveAttribute('data-complete', 'true')
  const body = await response.json()
  const actual = response.ok() ? await outcome.textContent() : body.error
  await testInfo.attach('qa-observation', {
    contentType: 'application/json',
    body: JSON.stringify({ expected: 'denied', actual, status: response.status(), body }),
  })
  expect(response.status()).toBe(200)
  expect(actual).toBe('denied')
})
