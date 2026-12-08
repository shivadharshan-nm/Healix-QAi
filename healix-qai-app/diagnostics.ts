import type { Diagnosis } from '../agent/triage/classify.js'
import type { Observation } from '../agent/workflow/records.js'

export function classifyRefund(item: Observation): Diagnosis | undefined {
  const { facts, checkId, kind } = item
  if (facts.status === 503 && (facts.body as Record<string, unknown> | undefined)?.dependency === 'refund-store') {
    return { cause: 'environment', defect: 'refund-store-unavailable', rationale: 'Refund API returned 503 and identified the unavailable refund-store dependency.' }
  }
  if (kind === 'eval' && item.status === 'fail') {
    const stale = typeof facts.expectedPolicy === 'string' && Array.isArray(facts.retrieved)
      && facts.retrieved.length > 0 && !facts.retrieved.includes(facts.expectedPolicy)
    return { cause: 'AI behavior', defect: stale ? 'chat-stale-refund-policy' : `chat:${checkId}`,
      rationale: stale ? 'The retrieved policy version differs from the expected active version.' : 'A deterministic chatbot assertion rejected the recorded answer.' }
  }
  if (facts.status === 200 && (facts.body as Record<string, unknown> | undefined)?.outcome === 'approved'
    && facts.signal === 'false' && item.actual === 'Processing' && item.expected === 'approved') {
    return { cause: 'test', defect: 'refund-ui-before-completion', rationale: 'The assertion read Processing while the completion signal was false.' }
  }
  if ((checkId === 'api.refund.boundary' || (checkId === 'ui.refund.outcome' && facts.signal === 'true'))
      && facts.status === 200 && item.expected === 'approved' && item.actual === 'denied'
      && (facts.body as Record<string, unknown> | undefined)?.reason === 'eligible') {
    return { cause: 'application', defect: 'refund-eligible-denied', rationale: 'The API identified an eligible refund and returned a denied outcome.' }
  }
  if (checkId === 'api.ledger.post' && facts.status === 200 && item.expected === 'posted' && item.actual === 'denied') {
    return { cause: 'application', defect: 'ledger-post-denied', rationale: 'The ledger endpoint returned denied for the expected posting.' }
  }
}
