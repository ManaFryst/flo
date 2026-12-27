const sensitive = /authorization|bearer|password|passwd|secret|token|api[_-]?key|access[_-]?key|credential|cookie|private[_-]?key/i
export function scrub(value: string, secrets: string[]) {
  let text = value
  for (const s of secrets) {
    if (!s || !text.includes(s)) continue
    // STDIO environments often contain short flags such as "1". Mask a
    // matching value, but preserve unrelated numbers, IDs and tool names.
    if (s.length >= 4 || text === s) text = text.replaceAll(s, '[redacted]')
  }
  return text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,'[redacted]')
    .replace(/\b(?:sk-(?:proj-)?[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w_]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,})\b/g,'[redacted]')
    .replace(/\bBearer\s+[\w.:+/=-]+/gi, 'Bearer [redacted]')
    .replace(/((?:password|token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[redacted]')
}

// Avoid publishing a partial credential while the rest may be in the next delta.
export function streamingText(value: string, secrets: string[]) {
  value = scrub(value, secrets)
  let end = value.length
  for (const secret of secrets) {
    for (let n = Math.min(secret.length - 1, value.length); n > value.length - end; n--) {
      if (value.endsWith(secret.slice(0, n))) { end = value.length - n; break }
    }
  }
  return value.slice(0, end)
}

type Schema = Record<string, unknown>
export function redact(value: unknown, secrets: string[], schema?: Schema, depth = 0): unknown {
  if (depth > 48) return '[depth limit]'
  if (schema?.writeOnly || schema?.['x-secret'] || schema?.format === 'password') return '[redacted]'
  if (typeof value === 'string') return scrub(value, secrets)
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(v => redact(v, secrets, schema?.items as Schema, depth + 1))
  const fields = schema?.properties as Record<string, Schema> | undefined
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [
    scrub(k, secrets), sensitive.test(k) ? '[redacted]' : redact(v, secrets, fields?.[k], depth + 1),
  ]))
}

export function bounded(value: unknown, bytes: number) {
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json) <= bytes) return { result: json, truncated: false }
  // The envelope stays valid JSON even when the original object cannot fit.
  let preview = Buffer.from(json).subarray(0, bytes - 128).toString('utf8')
  for (;;) {
    const result = JSON.stringify({ truncated: true, originalBytes: Buffer.byteLength(json), preview })
    if (Buffer.byteLength(result) <= bytes) return { result, truncated: true }
    preview = preview.slice(0, Math.floor(preview.length * .85))
  }
}

export function normalizeResult(value: unknown, secrets: string[], bytes: number) {
  const raw = value as { isError?: boolean; content?: {type: string; text?: string}[]; structuredContent?: unknown }
  if (!Array.isArray(raw?.content) && raw?.structuredContent === undefined) throw new Error('Missing tool content')
  const types = new Set<string>()
  if (raw.structuredContent !== undefined) types.add('structuredContent')
  const content = raw.content?.map(item => {
    types.add(item.type)
    return item.type === 'text' && typeof item.text === 'string'
      ? { type: 'text', text: item.text }
      : { type: item.type, omitted: true }
  })
  const isError = !!raw.isError
  return { ...bounded(redact({ isError, content, structuredContent: raw.structuredContent }, secrets), bytes),
    types: [...types].slice(0, 16).map(t => scrub(String(t), secrets).slice(0, 48)), isError }
}
