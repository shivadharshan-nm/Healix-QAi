const sensitiveKey = /(?:^|[_-])(?:authorization|cookie|password|passwd|secret|credentials|api[_-]?key|access[_-]?key|token)(?:$|[_-])/i
const credentialPatterns = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\b(?:gh[pousr]_|github_pat_|sk-|ATATT)[\w-]{6,}/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}\b/gi,
]

const labeledCredential = /(\b[\w-]{0,48}(?:authorization|password|cookie|secret|api[_-]?key|access[_-]?key|token)[\w-]{0,24}["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi

export function redactText(value: string): string {
  let safe = value
  for (const pattern of credentialPatterns) safe = safe.replace(pattern, '[redacted]')
  return safe.replace(labeledCredential, '$1"[redacted]"')
}

export function modelEvidence(value: string): string {
  const safe = redactText(value)
  if (safe.length <= 24_000) return safe
  return JSON.stringify({ excerpt: safe.slice(0, 23_000), originalLength: safe.length, truncated: true })
}

export function redact<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T
  if (Array.isArray(value)) return value.map(redact) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, sensitiveKey.test(key.replace(/([a-z\d])([A-Z])/g, '$1_$2')) ? '[redacted]' : redact(item),
    ])) as T
  }
  return value
}
