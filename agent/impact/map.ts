import { cases } from '../../evals/dataset.js'

export const impactVersion = 'support-impact-v2'

export const testMap = {
  'api.health': { file: 'tests/other.spec.ts', feature: 'smoke' },
  'api.shipping': { file: 'tests/other.spec.ts', feature: 'shipping' },
  'ui.support.heading': { file: 'tests/other.spec.ts', feature: 'navigation' },
  'api.ledger.post': { file: 'tests/other.spec.ts', feature: 'ledger' },
  'api.refund.boundary': { file: 'tests/refund-api.spec.ts', feature: 'refund' },
  'api.refund.outside': { file: 'tests/refund-api.spec.ts', feature: 'refund' },
  'api.refund.twenty-days': { file: 'tests/refund-api.spec.ts', feature: 'refund' },
  'ui.refund.outside': { file: 'tests/refund-ui.spec.ts', feature: 'refund' },
  'ui.refund.outcome': { file: 'tests/refund-ui.spec.ts', feature: 'refund' },
} as const

const evalMap = Object.fromEntries(cases.map(item => [item.id, {
  file: 'evals/dataset.ts', feature: item.id.startsWith('eval.refund.') ? 'refund' : 'chat',
}]))
export const checks: Record<string, { file: string; feature: string }> = { ...testMap, ...evalMap }

export const featurePaths = [
  { route: /^healix-qai-app\/policies\/[^/]+\.json$/, features: ['refund'], factor: 'Refund policy content' },
  { route: /^healix-qai-app\/chat\.ts$/, features: ['refund', 'chat'], factor: 'Support chatbot behavior' },
  { route: /^healix-qai-app\/shipping\//, features: ['shipping'], factor: 'Shipping change' },
  { route: /^healix-qai-app\/ledger\//, features: ['ledger'], factor: 'Ledger change' },
  { route: /^healix-qai-app\/navigation\//, features: ['navigation'], factor: 'Navigation change' },
] as const

export const sharedPath = /^(?:healix-qai-app\/(?:server|policy)\.ts$|agent\/|evals\/|package(?:-lock)?\.json$|tsconfig\.json$|playwright\.config\.ts$|\.github\/|tests\/(?:helpers|fixtures)\/)/
