import { createParser } from 'eventsource-parser'
import type { Definition, Generation, InputMessage, Model, Provider, ToolCall, Usage } from './domain'

export type Delta = { content: string; reasoning: string; model?: string }
type Destination = { url: string; key: string; signal: AbortSignal; fetcher?: typeof fetch }
export type Request = Destination & {
  model: Model
  messages: InputMessage[]
  generation: Generation
  tools?: Definition[]
  toolChoice?: 'auto'
}
type Completion = { calls: ToolCall[]; usage?: Usage }
export interface Adapter {
  discover(target: Destination): Promise<Model[]>
  complete(request: Request, update: (delta: Delta) => void): Promise<Completion>
}

// Never echo provider bodies, URLs or request headers in errors.
class ProviderError extends Error {}
export const describe = (error: unknown) => error instanceof ProviderError
  ? error.message : 'Connection interrupted. Check the provider and retry.'
const malformed = () => new ProviderError('Malformed provider response. Check the API base URL and response format.')
const incompatible = () => new ProviderError('Check whether this provider and model support native function calling.')
const invalidCalls = () => new ProviderError('Provider returned incomplete or conflicting native tool calls.')

export function normalizeUrl(value: string) {
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new ProviderError('Enter a complete HTTP or HTTPS base URL.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ProviderError('Use an HTTP(S) base URL without credentials, query parameters or fragments.')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/i, '').replace(/(\/v1)+$/i, '/v1')
  return url.origin + (path || '/v1')
}

async function request({ url, key, signal, fetcher }: Destination, body?: object, usingTools = false) {
  const base = normalizeUrl(url)
  const endpoint = base + (body ? '/chat/completions' : '/models')
  const headers: Record<string, string> = {}
  if (key) headers.Authorization = `Bearer ${key}`
  if (body) headers['Content-Type'] = 'application/json'
  const options: RequestInit = { signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' }
  let response: Response
  try {
    response = await (fetcher ?? fetch)(endpoint, { ...options, headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) })
  } catch {
    if (signal.aborted) throw new ProviderError('Request cancelled or timed out.')
    if (fetcher) throw new ProviderError('Server unreachable. Check the provider URL and TLS.')
    if (!body) {
      // A read-only, credential-free probe can reach a live server even if
      // the browser is not permitted to read its response.
      const probe = await fetch(endpoint, { ...options, mode: 'no-cors', redirect: 'follow' }).catch(() => null)
      if (probe) throw new ProviderError('Server reachable. Likely CORS restriction: allow this page’s origin and request headers.')
    }
    throw new ProviderError('Server unreachable or browser blocked the connection. Check URL, TLS and CORS.')
  }
  const status = response.status
  if (!response.ok) void response.body?.cancel().catch(() => {})
  if (status === 401 || status === 403) throw new ProviderError('Authentication failed. Check your API key and access.')
  if ([404, 405, 501].includes(status)) throw new ProviderError(body
    ? 'Chat endpoint or model unavailable. Check the base URL and model ID.'
    : 'Model discovery unsupported at this URL. Enter a model ID manually.')
  if (status === 429) throw new ProviderError('Rate limit or quota reached. Retry later.')
  if (usingTools && [400, 422].includes(status)) {
    throw new ProviderError(`Provider rejected the request (HTTP ${status}). Check native function calling support and generation settings.`)
  }
  if (!response.ok) throw new ProviderError(`Provider returned HTTP ${status}. Check the model and generation settings.`)
  return response
}

function parse(text: string) {
  try { return JSON.parse(text) } catch { throw malformed() }
}

export function payload(model: Model, messages: InputMessage[], generation: Generation, tools?: Definition[], toolChoice?: 'auto') {
  const options: Record<string, number> = {}
  for (const [name, value] of Object.entries(generation)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    const field = name === 'max_tokens' && model.supported?.includes('max_completion_tokens') ? 'max_completion_tokens' : name
    if (!model.supported || model.supported.includes(field)) options[field] = value
  }
  return {
    model: model.id, messages, stream: generation.stream, ...options,
    ...(tools?.length ? { tools, ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}),
    ...(generation.stream && (tools?.length || model.supported?.includes('stream_options'))
      ? { stream_options: { include_usage: true } } : {}),
  }
}

const maxCalls = 128
const maxArguments = 64 * 1024
const functionName = /^[A-Za-z0-9_-]{1,64}$/

type CallDraft = { index?: number; id?: string; name: string; arguments: string }

class NativeCalls {
  private drafts: CallDraft[] = []
  private indexes = new Map<number, CallDraft>()
  private ids = new Map<string, CallDraft>()
  private argumentSize = 0

  get size() { return this.drafts.length }

  add(value: unknown, incremental: boolean) {
    if (!Array.isArray(value) || value.length > maxCalls) throw invalidCalls()
    for (const [position, part] of value.entries()) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) throw invalidCalls()
      const index = part.index ?? (incremental ? undefined : position)
      const id = part.id ?? undefined
      const type = part.type ?? undefined
      const fn = part.function
      if ((index !== undefined && (!Number.isInteger(index) || index < 0 || index >= maxCalls))
        || (id !== undefined && (typeof id !== 'string' || id.length > 256 || !id || /\s/.test(id)))
        || (index === undefined && id === undefined)
        || (type !== undefined && type !== 'function')
        || (!incremental && (type !== 'function' || id === undefined))
        || (fn != null && (typeof fn !== 'object' || Array.isArray(fn)))) throw invalidCalls()

      const byIndex = this.indexes.get(index)
      const byId = this.ids.get(id)
      if ((!incremental && (byIndex || byId)) || (byIndex && byId && byIndex !== byId)) throw invalidCalls()
      let draft = byIndex ?? byId
      if (!draft) {
        if (this.size >= maxCalls) throw invalidCalls()
        draft = { name: '', arguments: '' }
        this.drafts.push(draft)
      }
      if (index !== undefined) {
        if (draft.index !== undefined && draft.index !== index) throw invalidCalls()
        draft.index = index
        this.indexes.set(index, draft)
      }
      if (id !== undefined) {
        if (draft.id !== undefined && draft.id !== id) throw invalidCalls()
        draft.id = id
        this.ids.set(id, draft)
      }

      const name = fn?.name ?? ''
      const args = fn?.arguments ?? ''
      if (typeof name !== 'string' || draft.name.length + name.length > 64
        || (name && !functionName.test(name)) || typeof args !== 'string'
        || draft.arguments.length + args.length > maxArguments
        || this.argumentSize + args.length > 4 * maxArguments) throw invalidCalls()
      draft.name += name
      draft.arguments += args
      this.argumentSize += args.length
    }
  }

  finish(): ToolCall[] {
    // Sort explicit indices first; stable sorting preserves first-seen order for ID-only calls.
    return this.drafts.sort((a, b) => (a.index ?? maxCalls) - (b.index ?? maxCalls)).map(draft => {
      if (!draft.id || !functionName.test(draft.name)) throw invalidCalls()
      // Keep the original argument text for history; require complete JSON before handing it off.
      try { JSON.parse(draft.arguments) } catch { throw invalidCalls() }
      return { id: draft.id, type: 'function', function: { name: draft.name, arguments: draft.arguments } }
    })
  }
}

function readUsage(value: unknown): Usage {
  if (!value || typeof value !== 'object') return {}
  const source = value as { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }
  const counts: Usage = {}
  for (const [field, count] of [
    ['input', source.prompt_tokens],
    ['output', source.completion_tokens],
    ['reasoning', source.completion_tokens_details?.reasoning_tokens],
  ] as const) {
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[field] = count
  }
  return counts
}

export async function consume(response: Response, update: (delta: Delta) => void, streaming: boolean, usingTools = false): Promise<Completion> {
  let received = false, done = false, finishReason: string | undefined
  let choiceIndex: number | undefined
  const usage: Usage = {}
  const nativeCalls = new NativeCalls()
  function reportedError(message: string) {
    return usingTools ? incompatible() : new ProviderError(message)
  }
  function read(data: string) {
    if (done) return
    if (data.trim() === '[DONE]') { done = true; return }
    const chunk = parse(data)
    if (chunk?.error) throw reportedError('Provider reported an error. Check model access and generation settings.')
    if (!Array.isArray(chunk?.choices)) throw malformed()
    Object.assign(usage, readUsage(chunk.usage))
    if (!chunk.choices.length) return
    const choice = chunk.choices[0]
    const reason = choice?.finish_reason
    if (reason === 'error' || choice?.error) throw reportedError('Provider stopped with an error.')
    const dataPart = choice?.delta ?? choice?.message
    if (reason === 'function_call' || dataPart?.function_call != null) throw incompatible()
    if ((usingTools || nativeCalls.size || dataPart?.tool_calls != null)
      && (chunk.choices.length > 1 || (choiceIndex !== undefined && choice?.index != null && choice.index !== choiceIndex))) {
      throw invalidCalls()
    }
    choiceIndex ??= choice?.index
    if (dataPart?.tool_calls != null) {
      if (finishReason) throw invalidCalls()
      nativeCalls.add(dataPart.tool_calls, choice?.delta != null)
    }
    if (reason != null) {
      if (typeof reason !== 'string') throw malformed()
      if ((usingTools || nativeCalls.size) && finishReason && reason !== finishReason) throw invalidCalls()
      finishReason = reason
    }
    if (!dataPart && finishReason) return
    if (!dataPart || typeof dataPart !== 'object' || Array.isArray(dataPart)) throw malformed()
    const content = dataPart.content ?? ''
    const reasoning = dataPart.reasoning_content ?? dataPart.reasoning ?? ''
    if (typeof content !== 'string' || typeof reasoning !== 'string') throw malformed()
    if (content || reasoning) {
      received = true
      update({ content, reasoning, model: typeof chunk.model === 'string' ? chunk.model : undefined })
    }
  }
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/json') || (!streaming && !type.includes('event-stream'))) {
    read(await response.text())
  } else {
    if (!response.body) throw malformed()
    const parser = createParser({ onEvent(event) {
      if (event.event === 'error') throw reportedError('Provider reported a streaming error.')
      read(event.data)
    } })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    try {
      while (!done) {
        const part = await reader.read()
        if (part.done) {
          parser.feed(decoder.decode() + '\n\n')
          break
        }
        parser.feed(decoder.decode(part.value, { stream: true }))
      }
    } finally { void reader.cancel().catch(() => {}) }
    if (!done && !finishReason) throw new ProviderError('Stream ended unexpectedly. Retry to generate a new answer.')
  }
  if (finishReason === 'length' && (usingTools || nativeCalls.size)) {
    throw new ProviderError('Provider reached the generation limit. Increase the token limit and retry.')
  }
  if ((nativeCalls.size > 0) !== (finishReason === 'tool_calls')) throw invalidCalls()
  const calls = nativeCalls.finish()
  if (!received && !calls.length) throw malformed()
  return Object.keys(usage).length ? { calls, usage } : { calls }
}

export const openAI: Adapter = {
  async discover(target) {
    const response = await request(target)
    const data = parse(await response.text())?.data
    if (!Array.isArray(data)) throw malformed()
    return data.map(item => {
      if (typeof item?.id !== 'string' || !item.id) throw malformed()
      return { id: item.id, supported: Array.isArray(item.supported_parameters) ? item.supported_parameters : undefined }
    })
  },
  async complete(req, update) {
    const usingTools = Boolean(req.tools?.length)
    const response = await request(req, payload(req.model, req.messages, req.generation, req.tools, req.toolChoice), usingTools)
    const completion = await consume(response, update, req.generation.stream, usingTools)
    if (!usingTools && completion.calls.length) throw incompatible()
    return completion
  },
}

export const adapterFor = (_provider: Provider): Adapter => openAI
