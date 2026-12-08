import { createServer, type IncomingMessage } from 'node:http'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { fixtureAnswer, type ChatAnswer } from './chat.js'
import { policies, purchaseDate, today } from './policy.js'

export const scenarioSchema = z.enum(['candidate', 'baseline', 'stale', 'product', 'environment', 'ambiguous', 'ledger', 'slow'])
export type Scenario = z.infer<typeof scenarioSchema>
export const day = z.iso.date()

const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Healix QAi</title>
<header>Healix QAi</header>
<main><h1>Refund an order</h1>
<form id="refund"><label>Purchase date <input name="purchased" type="date" value="${purchaseDate}" required></label>
<button>Request refund</button></form>
<p role="status" data-response="idle" data-complete="false">Ready</p>
<section><h2>Ask about returns</h2>
<form id="chat"><label>Question <input name="question" required maxlength="500"></label>
<button>Ask support</button></form>
<p id="answer" aria-live="polite"></p></section></main>
<script>
const form = document.querySelector('#refund');
const status = document.querySelector('[role=status]');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.dataset.complete = 'false';
  status.dataset.response = 'pending';
  status.textContent = 'Processing';
  try {
    const result = await fetch('/api/refund?purchased=' + encodeURIComponent(form.purchased.value));
    const data = await result.json();
    if (!result.ok) throw new Error(data.error);
    status.dataset.response = 'ready';
    const finish = () => {
      status.textContent = data.outcome;
      status.dataset.complete = 'true';
      console.info('Refund completed');
    };
    if (data.delay) setTimeout(finish, data.delay);
    else finish();
  } catch (error) {
    status.dataset.response = 'error';
    console.error('Refund request failed');
  }
});
const chat = document.querySelector('#chat');
const answer = document.querySelector('#answer');
chat.addEventListener('submit', async (event) => {
  event.preventDefault();
  answer.textContent = 'Looking up the policy';
  try {
    const result = await fetch('/api/chat?' + new URLSearchParams({ question: chat.question.value }));
    if (!result.ok) throw new Error('Chat unavailable');
    const data = await result.json();
    const sources = data.citations.length ? ' Source: ' + data.citations.join(', ') : '';
    answer.textContent = data.answer + sources;
  } catch {
    answer.textContent = 'Support chat is temporarily unavailable.';
  }
});
</script></html>`

function query(req: IncomingMessage) {
  return new URL(req.url ?? '/', 'http://localhost')
}

export function createHealixQaiApp(scenario: Scenario = 'candidate', model = 'fixture-stable',
  answer?: (question: string) => Promise<ChatAnswer>, completionDelay?: number) {
  const active = scenario === 'baseline' ? 'refund-v1' : 'refund-v2'
  const retrieved = scenario === 'stale' ? 'refund-v1' : active
  return createServer(async (req, res) => {
    const url = query(req)
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    } else if (url.pathname === '/health') {
      send(200, { ready: true })
    } else if (url.pathname === '/api/shipping') {
      send(200, { shipping: 'standard' })
    } else if (url.pathname === '/api/ledger') {
      send(200, { outcome: scenario === 'ledger' ? 'denied' : 'posted' })
    } else if (url.pathname === '/api/refund') {
      const date = day.safeParse(url.searchParams.get('purchased'))
      if (!date.success) return send(400, { error: 'Expected an ISO purchase date' })
      if (scenario === 'environment') return send(503, { error: 'Refund service unavailable', dependency: 'refund-store' })
      if (scenario === 'ambiguous') return send(500, { error: 'Unknown refund failure' })
      const age = (Date.parse(today) - Date.parse(date.data)) / 86_400_000
      const eligible = age >= 0 && age <= policies[active].days
      const outcome = eligible && scenario !== 'product' ? 'approved' : 'denied'
      send(200, { outcome, policy: active, reason: eligible ? 'eligible' : 'outside-window', delay: completionDelay ?? (scenario === 'slow' ? 700 : 0) })
    } else if (url.pathname === '/api/chat') {
      const question = z.string().min(1).max(500).safeParse(url.searchParams.get('question'))
      if (!question.success) return send(400, { error: 'Invalid question' })
      try {
        send(200, answer ? await answer(question.data) : fixtureAnswer(question.data, retrieved, model))
      } catch {
        send(502, { error: 'Chat provider unavailable' })
      }
    } else {
      send(404, { error: 'Unknown route' })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scenario = scenarioSchema.parse(process.env.QA_SCENARIO ?? 'candidate')
  const port = z.coerce.number().int().min(1).max(65535).parse(process.env.HEALIX_QAI_PORT ?? process.env.DEMO_PORT ?? 4173)
  createHealixQaiApp(scenario).listen(port, '127.0.0.1', () => console.log(`Healix QAi at http://127.0.0.1:${port}`))
}
