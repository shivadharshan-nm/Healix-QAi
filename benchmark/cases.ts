import type { Plan } from '../agent/workflow/run.js'

export const impactCases = [
  { id: 'refund-policy-stale', scenario: 'stale', path: 'healix-qai-app/policies/refund-v2.json', failures: 3, missed: 0 },
  { id: 'unknown-path-product', scenario: 'product', path: 'new/refund-adapter.ts', failures: 2, missed: 0 },
  { id: 'shipping-cross-feature', scenario: 'product', path: 'healix-qai-app/shipping/support-link.ts', failures: 2, missed: 2 },
  { id: 'ledger-change', scenario: 'ledger', path: 'healix-qai-app/ledger/post.ts', failures: 1, missed: 0 },
] as const satisfies ReadonlyArray<{ id: string; scenario: Plan['scenario']; path: string; failures: number; missed: number }>

export const triageCases = [
  { scenario: 'product', cause: 'application', checks: ['api.refund.boundary', 'ui.refund.outcome'] },
  { scenario: 'ledger', cause: 'application', checks: ['api.ledger.post'] },
  { scenario: 'stale', cause: 'AI behavior', checks: ['eval.refund.window', 'eval.refund.last-day', 'eval.refund.consistency'] },
  { scenario: 'environment', cause: 'environment', checks: ['api.refund.boundary', 'api.refund.outside', 'api.refund.twenty-days', 'ui.refund.outcome', 'ui.refund.outside'] },
  { scenario: 'ambiguous', cause: 'unknown', checks: ['api.refund.boundary', 'api.refund.outside', 'api.refund.twenty-days', 'ui.refund.outcome', 'ui.refund.outside'] },
  { scenario: 'slow', cause: 'test', checks: ['ui.refund.outcome'] },
] as const
