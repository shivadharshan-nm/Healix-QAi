import { expect, test } from '@playwright/test'

test('api.health', async ({ request }) => {
  expect(await (await request.get('/health')).json()).toEqual({ ready: true })
})

test('api.shipping', async ({ request }) => {
  expect(await (await request.get('/api/shipping')).json()).toEqual({ shipping: 'standard' })
})

test('ui.support.heading', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('Healix QAi')
  await expect(page.getByRole('banner')).toHaveText('Healix QAi')
  await expect(page.getByRole('heading', { name: 'Refund an order' })).toBeVisible()
})

test('api.ledger.post', async ({ request }, info) => {
  const actual = (await (await request.get('/api/ledger')).json()).outcome
  await info.attach('qa-observation', {
    contentType: 'application/json',
    body: JSON.stringify({ expected: 'posted', actual, status: 200 }),
  })
  expect(actual).toBe('posted')
})
