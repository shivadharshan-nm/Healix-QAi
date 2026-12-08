import { expect, test } from '@playwright/test'
import compact from '../modules/compact.js'

test('loads the library and compacts an array', () => expect(compact([false, 'ready', 0])).toEqual(['ready']))
