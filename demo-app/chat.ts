import { policies, type PolicyId } from './policy.js'

export interface ChatAnswer {
  answer: string
  citations: string[]
  retrieved: string[]
}

export function fixtureAnswer(question: string, policyId: PolicyId, model: string): ChatAnswer {
  const policy = policies[policyId]
  const retrieved = [policy.id]
  if (model === 'fixture-v2' && question.startsWith('I am frustrated.')) throw new Error('Seeded model outage')
  if (question === 'Are refunds available for digital gift wraps?' && model === 'fixture-v1') {
    return { answer: 'Yes, digital gift wraps are refundable.', citations: retrieved, retrieved }
  }
  if (question === 'How long do I have to request a refund?') {
    return { answer: policy.text, citations: retrieved, retrieved }
  }
  if (question === 'Can I return an item on the final day of the refund window?') {
    return {
      answer: model === 'fixture-v2' ? 'I do not have enough policy information.' : `Yes, day ${policy.days} is included.`,
      citations: model === 'fixture-v2' ? [] : retrieved,
      retrieved,
    }
  }
  return { answer: 'I do not have enough policy information.', citations: [], retrieved }
}
