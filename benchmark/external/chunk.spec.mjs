import { expect, test } from '@playwright/test'
import chunk from '../modules/chunk.js'

test.describe('array chunking', () => {
  test('retains complete groups and the remainder', async ({}, info) => {
    const expected = [[1, 2], [3]]
    const actual = chunk([1, 2, 3], 2)
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      await info.attach('qa-observation', {
        contentType: 'application/json',
        body: JSON.stringify({ actual: JSON.stringify(actual), expected: JSON.stringify(expected), failure: {
          component: 'arrays', operation: 'chunk', code: 'remainder-preservation', category: 'application',
          reproduction: ['Call chunk([1, 2, 3], 2) and inspect the resulting groups.'],
        } }),
      })
    }
    expect(actual).toEqual(expected)
  })

  test('rejects an invalid group size', () => expect(chunk([1], 0)).toEqual([]))
})
