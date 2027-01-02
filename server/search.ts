import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { destinationFetch, validatePublicDestination } from './network.ts'
import { check, PublicError } from './persistence.ts'
import { scrub } from './redact.ts'
import type { ToolSpec } from './registry.ts'

type Provider = 'exa' | 'tinyfish'
export type SearchConfig = { primary: Provider; fallback: 'none' | Provider; key?: string; tested?: boolean }
export type SearchResult = { title?: string; url: string; description?: string; published?: string }

const maxQuery = 500
const maxResults = 5
const maxResponseBytes = 512 * 1024
const timeoutMs = 8000
const exaEndpoint = 'https://mcp.exa.ai/mcp'
const tinyfishEndpoint = 'https://api.search.tinyfish.ai/'
const exaTool = 'web_search_exa'
const labels = { exa: 'Exa', tinyfish: 'TinyFish' }
const retryAt = {exa:0,tinyfish:0}
function respectRetryAfter(provider: Provider, response: Response) {
  const value=response.headers.get('retry-after')
  if (!value || ![429,503].includes(response.status)) return
  const until=/^\d+$/.test(value) ? Date.now()+Number(value)*1000 : Date.parse(value)
  if (Number.isFinite(until)) retryAt[provider]=Math.max(retryAt[provider],until)
}
const testQuery = 'Node.js official documentation test runner node:test'

export const searchTool: ToolSpec = {
  name: 'web_search',
  description: 'Find public web sources. Send only a standalone public query, without private information, credentials or conversation history.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: maxQuery },
      limit: { type: 'integer', minimum: 1, maximum: maxResults },
      freshness: { type:'string',maxLength:64,description:'Optional preference; reported as unsupported when unavailable.' },
      domains: {type:'array',maxItems:8,items:{type:'string',maxLength:253},description:'Domain restrictions require provider support.'},
    },
    required: ['query'],
    additionalProperties: false,
  },
}

const sensitive = [
  /[\x00-\x1f\x7f]|%0[\da-f]/i,
  /[\w.!#$%&'*+/=?^`{|}~-]+(?:@|%40)[\w-]+(?:\.[\w-]+)+/i,
  /\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w_]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,})\b/i,
  /\b(?:api[ _-]?key|access[ _-]?key|client[ _-]?secret|password|passphrase|token|secret|authorization|cookie|credential)\s*["']?\s*[:=]\s*\S/i,
  /\b(?:my|our)\s+(?:email|phone(?: number)?|address|account(?: number)?|password|passphrase|api key|token|medical record|conversation|chat history)\b/i,
  /\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9.-]+\.(?:localhost|local|internal|lan|home|test|onion))\b|\[(?:[\da-f]*:){2,}[\da-f:.]*\]/i,
  /\bfile:\/|(?:^|\s)(?:~\/|\/(?:home|Users|root|tmp|etc|var|mnt|run|proc)\/|[a-z]:\\|\\\\)\S/i,
  /https?:\/\/[^\s/?#]*@|\b(?:\+?\d{1,3}[- .])?\(?\d{3}\)?[- .]\d{3}[- .]\d{4}\b|\b\d{3}-\d{2}-\d{4}\b/i,
]

export function publicQuery(value: unknown, key?: string): asserts value is string {
  check(typeof value === 'string' && value.length <= maxQuery && value.trim(), 'Enter a public search query of 1–500 characters.')
  let decoded = value
  try { decoded = decodeURIComponent(value) } catch { /* A literal percent sign is valid. */ }
  const text = decoded.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
  check(!sensitive.some(pattern => pattern.test(text)) && !(key && (value.includes(key) || text.includes(key))),
    'Search queries cannot contain private information or credentials.')
}

type Failure = 'auth' | 'rate' | 'unavailable' | 'timeout' | 'credits' | 'forbidden' | 'invalid'
class SearchFailure extends PublicError {
  readonly kind: Failure
  constructor(provider: Provider, kind: Failure) {
    const messages: Record<Failure, string> = {
      auth: 'authentication failed.',
      rate: 'rate limit reached.',
      unavailable: 'is temporarily unavailable.',
      timeout: 'search timed out.',
      credits: 'search credits are unavailable.',
      forbidden: 'rejected the search request.',
      invalid: 'returned an unsupported search response.',
    }
    super(`${labels[provider]} ${messages[kind]}`)
    this.kind = kind
  }
}

function statusFailure(provider: Provider, status?: number): SearchFailure {
  if (status === 401 || (provider === 'exa' && status === 403)) return new SearchFailure(provider, 'auth')
  if (status === 402) return new SearchFailure(provider, 'credits')
  if (status === 403) return new SearchFailure(provider, 'forbidden')
  if (status === 408) return new SearchFailure(provider, 'timeout')
  if (status === 429) return new SearchFailure(provider, 'rate')
  if (status !== undefined && status >= 500 && status <= 599) return new SearchFailure(provider, 'unavailable')
  return new SearchFailure(provider, 'invalid')
}

function checkCancellation(signal: AbortSignal) {
  check(!signal.aborted, 'Web search was cancelled.')
}

function boundedResponse(response: Response, provider: Provider): Response {
  if (!response.body) return response
  let size = 0
  return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > maxResponseBytes) throw new SearchFailure(provider, 'invalid')
      controller.enqueue(chunk)
    },
  })), { status: response.status, statusText: response.statusText, headers: response.headers })
}

function resultUrl(value: unknown, key?: string): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || (key && value.includes(key))) return
  try {
    const url = validatePublicDestination(value.split('#', 1)[0])
    if ([...url.searchParams.keys()].some(name => /^(?:api[-_]?key|token|access[-_]?token|password|secret|signature|credential|x-amz-.+)$/i.test(name))
      || url.href.length > 1024) return
    return url.href
  } catch { return undefined }
}

function textField(value: unknown, max: number, key?: string): string | undefined {
  if (typeof value !== 'string' || /^n\/a$/i.test(value.trim())) return
  return scrub(value, key ? [key] : []).replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, max) || undefined
}

type Candidate = { url?: unknown; title?: unknown; description?: unknown; published?: unknown }
function normalize(candidates: Candidate[], limit: number, key?: string): SearchResult[] {
  const results: SearchResult[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const url = resultUrl(candidate.url, key)
    if (!url || seen.has(url)) continue
    seen.add(url)
    results.push({
      url,
      title: textField(candidate.title, 180, key),
      description: textField(candidate.description, 600, key),
      published: textField(candidate.published, 48, key),
    })
    if (results.length === limit) break
  }
  return results
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function exaCandidates(response: CallToolResult): Candidate[] {
  const text = response.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n\n---\n\n')
  if (response._meta?.['ai.exa/rateLimited'] === true) throw new SearchFailure('exa', 'rate')
  if (response.isError) {
    const status = /^web_search_exa error \((\d{3})\):/i.exec(text)?.[1]
    if (status) throw statusFailure('exa', Number(status))
    if (/^You've hit Exa's free MCP rate limit\b/i.test(text)) throw new SearchFailure('exa', 'rate')
    if (/^web_search_exa error: web_search_exa timed out\b/i.test(text)) throw new SearchFailure('exa', 'timeout')
    throw new SearchFailure('exa', 'invalid')
  }
  const structured = object(response.structuredContent).results
  if (Array.isArray(structured)) return structured.map(entry => {
    const { url, title, highlights, text, publishedDate } = object(entry)
    return {
      url, title, published: publishedDate,
      description: Array.isArray(highlights) ? highlights.filter(item => typeof item === 'string').join(' ') : text,
    }
  })
  if (/^No search results found\b/i.test(text)) return []
  const results = text.split(/\r?\n\r?\n---\r?\n\r?\n/).flatMap(block => {
    const record = /^Title:[ \t]*([^\r\n]*)\r?\nURL:[ \t]*(\S+)(?:\r?\nPublished:[ \t]*([^\r\n]*))?(?:\r?\nAuthor:[^\r\n]*)?(?:\r?\n(?:Highlights|Text):[ \t]*([\s\S]*))?/i.exec(block)
    return record ? [{ title: record[1], url: record[2], published: record[3], description: record[4] }] : []
  })
  if (!results.length) throw new SearchFailure('exa', 'invalid')
  return results
}

async function searchExa(query: string, limit: number, signal: AbortSignal) {
  const fetchAtDestination = destinationFetch(exaEndpoint,true)
  const transport = new StreamableHTTPClientTransport(new URL(`${exaEndpoint}?tools=${exaTool}`), {
    fetch: async (input, init) => {
      const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal
      const response = await fetchAtDestination(input, { ...init, signal: requestSignal })
      if (!response.ok) {
        respectRetryAfter('exa',response)
        void response.body?.cancel().catch(() => {})
        throw new StreamableHTTPError(response.status, 'Exa HTTP request failed.')
      }
      return boundedResponse(response, 'exa')
    },
    reconnectionOptions: {
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  })
  const client = new Client({ name: 'Flo', version: '0.5.0' })
  try {
    await client.connect(transport, { timeout: timeoutMs })
    const listing = await client.request({ method: 'tools/list' }, ListToolsResultSchema, { signal, timeout: timeoutMs })
    const schema = listing.tools.find(tool => tool.name === exaTool)?.inputSchema
    const properties = schema?.properties
    if (object(properties?.query).type !== 'string'
      || !['integer', 'number'].includes(String(object(properties?.numResults).type))
      || schema?.required?.some(name => !['query', 'objective', 'numResults'].includes(name))) {
      throw new SearchFailure('exa', 'invalid')
    }
    const args: Record<string, unknown> = { query, numResults: limit }
    if (schema?.required?.includes('objective')) {
      if (object(properties?.objective).type !== 'string') throw new SearchFailure('exa', 'invalid')
      args.objective = 'Rank relevant primary and official public sources first; favor material that directly answers the query.'
    }
    const result = await client.request({ method: 'tools/call', params: { name: exaTool, arguments: args } },
      CallToolResultSchema, { signal, timeout: timeoutMs })
    return exaCandidates(result)
  } finally {
    await client.close().catch(() => {})
  }
}

function tinyfishKey(config: SearchConfig, testing: boolean): string {
  check(typeof config.key === 'string' && /^[\x21-\x7e]{1,512}$/.test(config.key), 'Enter a valid TinyFish API key.')
  check(testing || config.tested === true, 'Test the TinyFish API key before searching.')
  return config.key
}

async function searchTinyfish(query: string, key: string, signal: AbortSignal) {
  const url = new URL(tinyfishEndpoint)
  url.searchParams.set('query', query)
  const response = await destinationFetch(tinyfishEndpoint,true)(url, {
    headers: { accept: 'application/json', 'X-API-Key': key }, signal,
  })
  if (!response.ok) {
    respectRetryAfter('tinyfish',response)
    void response.body?.cancel().catch(() => {})
    throw statusFailure('tinyfish', response.status)
  }
  let data: unknown
  try { data = await boundedResponse(response, 'tinyfish').json() }
  catch { throw new SearchFailure('tinyfish', 'invalid') }
  const { results } = object(data)
  if (!Array.isArray(results)) throw new SearchFailure('tinyfish', 'invalid')
  return results.map(entry => {
    const { url, title, snippet, date } = object(entry)
    return { url, title, description: snippet, published: date }
  })
}

async function searchProvider(provider: Provider, query: string, limit: number, config: SearchConfig,
  caller: AbortSignal, testing = false): Promise<SearchResult[]> {
  checkCancellation(caller)
  const key = provider === 'tinyfish' ? tinyfishKey(config, testing) : undefined
  if (retryAt[provider]>Date.now()) throw new SearchFailure(provider,'rate')
  const exchange = new AbortController()
  const abort = () => exchange.abort('Web search was cancelled.')
  caller.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => exchange.abort('Web search timed out.'), timeoutMs)
  try {
    const candidates = key
      ? await searchTinyfish(query, key, exchange.signal)
      : await searchExa(query, limit, exchange.signal)
    checkCancellation(caller)
    return normalize(candidates, limit, config.key)
  } catch (error) {
    checkCancellation(caller)
    if (exchange.signal.aborted || (error instanceof McpError && error.code === ErrorCode.RequestTimeout)) {
      throw new SearchFailure(provider, 'timeout')
    }
    if (error instanceof SearchFailure) throw error
    if (error instanceof StreamableHTTPError) throw statusFailure(provider, error.code)
    if (error instanceof McpError && error.code >= 400 && error.code <= 599) throw statusFailure(provider, error.code)
    if (error instanceof TypeError || (error instanceof McpError && error.code === ErrorCode.ConnectionClosed)) {
      throw new SearchFailure(provider, 'unavailable')
    }
    throw new SearchFailure(provider, 'invalid')
  } finally {
    clearTimeout(timer)
    caller.removeEventListener('abort', abort)
    exchange.abort()
  }
}

export async function search(config: SearchConfig, args: Record<string, unknown>, signal: AbortSignal):
  Promise<{ provider: string; results: SearchResult[]; note?: string }> {
  checkCancellation(signal)
  check(config.primary === 'exa' || config.primary === 'tinyfish', 'Select a web search provider.')
  const { query, limit = maxResults } = args
  check(!args.freshness && !args.domains,'These search endpoints do not support freshness or domain filters. No query was sent.')
  publicQuery(query, config.key)
  check(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= maxResults, 'Choose 1–5 search results.')
  const trimmed = query.trim()
  try {
    const results = await searchProvider(config.primary, trimmed, limit, config, signal)
    return { provider: config.primary, results }
  } catch (error) {
    const { fallback } = config
    if (!(error instanceof SearchFailure) || !['rate', 'unavailable', 'timeout'].includes(error.kind)
      || fallback === config.primary || !(fallback === 'exa' || (fallback === 'tinyfish' && config.key && config.tested === true))) throw error
    const results = await searchProvider(fallback, trimmed, limit, config, signal)
    return { provider: fallback, results, note: `${error.message} Used ${labels[fallback]} instead.` }
  }
}

export async function testSearch(config: SearchConfig, provider: Provider, signal: AbortSignal): Promise<string> {
  check(provider === 'exa' || provider === 'tinyfish', 'Select a web search provider.')
  const results = await searchProvider(provider, testQuery, 1, config, signal, true)
  check(results.length, `${labels[provider]} returned no usable sources for the connection test.`)
  return `${labels[provider]} connection verified.`
}
