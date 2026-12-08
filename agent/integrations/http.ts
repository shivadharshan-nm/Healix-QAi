export type Transport = typeof fetch

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function rest(origin: string, headers: Record<string, string>, fetcher: Transport = fetch) {
  return async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Expected a service-relative REST path')
    const response = await fetcher(new URL(path, origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new HttpError(response.status, `Remote ${method} returned HTTP ${response.status}`)
    return response.status === 204 ? undefined : response.json()
  }
}

export async function maybe<T>(task: () => Promise<T>): Promise<T | undefined> {
  try { return await task() } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined
    throw error
  }
}
