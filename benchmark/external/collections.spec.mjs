import { expect, test } from '@playwright/test'
import groupBy from '../modules/groupBy.js'

test('groups values by computed key', () => expect(groupBy([1, 2, 3], value => value % 2)).toEqual({ 0: [2], 1: [1, 3] }))
test('returns an empty object for an empty collection', () => expect(groupBy([], String)).toEqual({}))
