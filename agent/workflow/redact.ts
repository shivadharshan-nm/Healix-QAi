const credentialPatterns = [
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+/gi,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  /\b(?:authorization|password|api[_-]?key|cookie|token)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
]

export function redactText(value: string): string {
  let safe = value
  for (const pattern of credentialPatterns) safe = safe.replace(pattern, '[redacted]')
  return safe.slice(0, 8_000)
}

export function redact<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T
  if (Array.isArray(value)) return value.map(redact) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, /^(authorization|cookie|password|api[_-]?key|token)$/i.test(key) ? '[redacted]' : redact(item),
    ])) as T
  }
  return value
}
