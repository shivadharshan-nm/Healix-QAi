import OpenAI from 'openai'
import { z } from 'zod'
import { modelEvidence, redactText } from '../workflow/redact.js'
import { systemPrompt } from '../../evals/dataset.js'
import type { PolicyId } from '../../healix-qai-app/policy.js'
import type { ChatAnswer } from '../../healix-qai-app/chat.js'

export interface ModelProvider {
  id: string
  complete(instructions: string, data: string): Promise<unknown>
}

export function openAIProvider(model: string): ModelProvider {
  const apiKey = z.string().min(1).parse(process.env.OPENAI_API_KEY)
  const sdk = new OpenAI({ apiKey, maxRetries: 0, timeout: 20_000 })
  return {
    id: model,
    async complete(instructions, data) {
      const response = await sdk.responses.create({
        model, instructions: redactText(instructions), input: modelEvidence(data), max_output_tokens: 600,
        text: { format: { type: 'json_object' } },
      })
      return JSON.parse(response.output_text) as unknown
    },
  }
}

export function modelAnswer(provider: ModelProvider, policy: PolicyId) {
  const schema = z.object({ answer: z.string().max(3_000), citations: z.array(z.string()).max(5) })
  return async (question: string): Promise<ChatAnswer> => ({
    ...schema.parse(await provider.complete(systemPrompt(policy), question)), retrieved: [policy],
  })
}
