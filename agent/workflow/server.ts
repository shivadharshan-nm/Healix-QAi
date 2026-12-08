import { once } from 'node:events'
import { createHealixQaiApp, type Scenario } from '../../healix-qai-app/server.js'
import type { ChatAnswer } from '../../healix-qai-app/chat.js'

export async function withHealixQaiApp<T>(scenario: Scenario, model: string, execute: (url: string) => Promise<T>,
  answer?: (question: string) => Promise<ChatAnswer>, completionDelay?: number) {
  const server = createHealixQaiApp(scenario, model, answer, completionDelay)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  try {
    return await execute(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
  }
}
