import v1 from './policies/refund-v1.json' with { type: 'json' }
import v2 from './policies/refund-v2.json' with { type: 'json' }

export const policies = { 'refund-v1': v1, 'refund-v2': v2 } as const
export type PolicyId = keyof typeof policies
export const purchaseDate = '2026-05-01'
export const today = '2026-05-15'
