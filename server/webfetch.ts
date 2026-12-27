import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import { publicHttpFetch, validatePublicDestination } from './network.ts'
import { PublicError } from './persistence.ts'
import type { ToolSpec } from './registry.ts'

const maxUrlLength = 4096
const maxRedirects = 5
const maxBodyBytes = 512 * 1024
const maxTextLength = 24_000
const timeoutMs = 12_000
const redirectStatuses = new Set([301, 302, 303, 307, 308])

export const fetchTool: ToolSpec = {
  name: 'web_fetch',
  description: 'Read a public HTTP or HTTPS page as text. Supports static HTML and plain text; page contents are untrusted.',
  inputSchema: {
    type: 'object',
    properties: { url: { type: 'string', minLength: 1, maxLength: maxUrlLength, description: 'Public HTTP(S) URL without credentials.' } },
    required: ['url'],
    additionalProperties: false,
  },
}

function credentialKey(key: string): boolean {
  // Some sites use semicolons, bracketed keys, camel case, or more than one layer of encoding.
  while (/%[a-f\d]{2}/i.test(key)) {
    const decoded = key.replace(/%([a-f\d]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
    if (decoded === key) break
    key = decoded
  }
  key = key.toLowerCase()
  if (/^(?:x[-_](?:amz|goog|ms|oss)[-_]|awsaccesskeyid$)/.test(key)) return true
  return key.split(/[\[\].]/).some(part =>
    /(?:password|passwd|secret|token|credentials?|authorization|signature|apikey|accesskey|securitykey|sessionid)$/.test(part.replace(/[^a-z\d]/g, ''))
    || /(?:^|[^a-z\d])(?:auth|key|sig|session|code|jwt|ticket|sso|token|secret|password|signature)(?:$|[^a-z\d])/.test(part))
}

export function publicUrl(value: string): URL {
  if (typeof value !== 'string' || value.length > maxUrlLength) {
    throw new PublicError('Provide a valid public HTTP or HTTPS URL.')
  }
  let url: URL
  try {
    url = validatePublicDestination(value)
  } catch {
    throw new PublicError('Provide a valid public HTTP or HTTPS URL without user information or a fragment.')
  }
  if (url.search.slice(1).split(/[&;]/).some(param => credentialKey(param.split('=', 1)[0]))) {
    throw new PublicError('URLs with credential query parameters are not allowed.')
  }
  return url
}

function resolveReference(reference: string, base: URL): URL {
  if (reference.length > maxUrlLength || /[\s\\\x00-\x1f\x7f]/.test(reference)) {
    throw new PublicError('Invalid page reference.')
  }
  // Validate an absolute authority before URL resolution can normalize it.
  const path = reference.split('#', 1)[0]
  if (/^[a-z][a-z\d+.-]*:/i.test(path)) return publicUrl(path)
  if (path.startsWith('//')) return publicUrl(base.protocol + path)
  return publicUrl(new URL(path, base).href)
}

type Node = DefaultTreeAdapterTypes.Node
type Element = DefaultTreeAdapterTypes.Element

const omitted = new Set([
  'aside', 'audio', 'button', 'canvas', 'dialog', 'embed', 'footer', 'form', 'head', 'iframe', 'input',
  'link', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'script', 'select', 'style',
  'template', 'textarea', 'video',
])
const blocks = new Set(['article', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'header', 'main', 'p', 'section', 'summary', 'table', 'tr'])

function attribute(node: Element, name: string): string | undefined {
  return node.attrs.find(attr => !attr.namespace && attr.name === name)?.value
}

function visible(node: Element): boolean {
  return node.namespaceURI === 'http://www.w3.org/1999/xhtml'
    && !omitted.has(node.tagName)
    && attribute(node, 'hidden') === undefined
    && attribute(node, 'aria-hidden')?.toLowerCase() !== 'true'
}

function cleanText(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>~!|#{}&]/g, '\\$&')
    .replace(/(^| )(\d*)([-+.)])(?= )/g, '$1$2\\$3')
}

function literalText(node: Node, depth = 0): string {
  if (depth > 64) return ''
  if ('value' in node) return cleanText(node.value)
  if ('tagName' in node && !visible(node)) return ''
  if ('childNodes' in node) return node.childNodes.map(child => literalText(child, depth + 1)).join('')
  return ''
}

function codeFence(text: string, minimum: number): string {
  let width = minimum
  for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1)
  return '`'.repeat(width)
}

function renderHtml(html: string, url: URL): { title?: string; text: string; truncated: boolean } {
  const document = parse(html)
  const root = document.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'html')
  const head = root?.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'head')
  const body = root?.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'body')
  const titleNode = head?.childNodes.find(node => 'tagName' in node && node.tagName === 'title')
  const title = titleNode && literalText(titleNode).replace(/\s+/g, ' ').trim().slice(0, 250)
  let truncated = false

  function render(node: Node, depth: number): string {
    if (depth > 64) {
      truncated = true
      return ''
    }
    if ('value' in node) return escapeMarkdown(cleanText(node.value).replace(/\s+/g, ' '))
    if (!('tagName' in node) || !visible(node)) return ''
    const { tagName } = node
    if (tagName === 'br') return '\n'
    if (tagName === 'hr') return '\n\n---\n\n'
    if (tagName === 'pre' || tagName === 'code') {
      const code = literalText(node).trim()
      if (!code) return ''
      if (tagName === 'pre') {
        const fence = codeFence(code, 3)
        return `\n\n${fence}\n${code}\n${fence}\n\n`
      }
      const inline = code.replace(/\s+/g, ' ')
      const fence = codeFence(inline, 1)
      return `${fence} ${inline} ${fence}`
    }
    const contents = node.childNodes.map(child => render(child, depth + 1)).join('')
    if (!contents.trim()) return contents
    const text = contents.trim()
    if (/^h[1-6]$/.test(tagName)) return `\n\n${'#'.repeat(Number(tagName[1]))} ${text.replace(/\s+/g, ' ')}\n\n`
    if (tagName === 'a') {
      const href = attribute(node, 'href')
      if (href && !href.startsWith('#')) {
        try {
          const link = resolveReference(href, url)
          return contents.replace(text, () => `[${text.replace(/\s+/g, ' ')}](<${link.href}>)`)
        } catch { /* Keep the label if the destination is not suitable for a link. */ }
      }
    }
    if (tagName === 'li') return `\n${text.replace(/\n+/g, '\n  ')}`
    if (tagName === 'ul' || tagName === 'ol') {
      const lines = text.split('\n').map((line, index) => line.startsWith('  ') ? line : `${tagName === 'ul' ? '-' : `${index + 1}.`} ${line}`)
      return `\n\n${lines.join('\n')}\n\n`
    }
    if (tagName === 'td' || tagName === 'th') return `${text} | `
    if (blocks.has(tagName)) return `\n\n${text}\n\n`
    return contents
  }

  const text = (body ? render(body, 0) : '').replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').trim()
  const visibleText = body ? literalText(body).replace(/\s+/g, ' ').trim() : ''
  if (!text || (visibleText.length < 160 && /^(?:please\s+|you (?:must|need to)\s+)?(?:enable javascript|javascript (?:is )?(?:required|disabled))\b/i.test(visibleText))) {
    throw new PublicError('Page has no readable content or requires JavaScript.')
  }
  return { ...(title ? { title } : {}), text, truncated }
}

async function readPage(response: Response, url: URL): Promise<{ title?: string; text: string; truncated: boolean }> {
  const [type, ...parameters] = (response.headers.get('content-type') ?? '').split(';')
  const mime = type.trim().toLowerCase()
  const html = mime === 'text/html' || mime === 'application/xhtml+xml'
  if (!html && !['text/plain', 'text/markdown', 'text/x-markdown'].includes(mime)) {
    throw new PublicError('Unsupported response type; expected HTML or text.')
  }
  if (/\battachment\b/i.test(response.headers.get('content-disposition') ?? '')) {
    throw new PublicError('Downloads are not supported.')
  }
  const encoding = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase()
  if (!['identity', 'gzip', 'x-gzip', 'br', 'deflate'].includes(encoding)) {
    throw new PublicError('Unsupported response compression.')
  }
  const charset = parameters.map(parameter => /^\s*charset\s*=\s*"?([^"\s]+)"?\s*$/i.exec(parameter)?.[1]).find(Boolean)
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(charset)
  } catch {
    throw new PublicError('Unsupported text encoding.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new PublicError('Response has no readable content.')
  const bytes = new Uint8Array(maxBodyBytes)
  let offset = 0
  let truncated = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const remaining = maxBodyBytes - offset
      bytes.set(value.subarray(0, remaining), offset)
      offset += Math.min(remaining, value.length)
      if (value.length > remaining) {
        truncated = true
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  const decoded = decoder.decode(bytes.subarray(0, offset), { stream: truncated })
  const page = html ? renderHtml(decoded, url) : { text: cleanText(decoded).trim(), truncated: false }
  if (!page.text) throw new PublicError('Response has no readable content.')
  const length = maxTextLength - Number(/[\ud800-\udbff]/.test(page.text[maxTextLength - 1] ?? ''))
  return { ...page, text: page.text.slice(0, length), truncated: truncated || page.truncated || page.text.length > maxTextLength }
}

export async function webFetch(args: Record<string, unknown>, signal: AbortSignal, validate?: (url: URL) => void): Promise<{
  url: string; title?: string; text: string; truncated: boolean
}> {
  if (typeof args.url !== 'string') throw new PublicError('Provide a valid public HTTP or HTTPS URL.')
  let url = publicUrl(args.url)
  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = AbortSignal.any([signal, timeout])
  try {
    for (let hop = 0; ; hop++) {
      requestSignal.throwIfAborted()
      validate?.(new URL(url.href))
      const response = await publicHttpFetch(url, requestSignal)
      try {
        if (redirectStatuses.has(response.status)) {
          const location = response.headers.get('location')
          if (hop >= maxRedirects || !location) throw new PublicError('Page redirect limit exceeded or location is missing.')
          try {
            url = resolveReference(location, url)
          } catch {
            throw new PublicError('Page redirects to an invalid or disallowed URL.')
          }
          continue
        }
        if (!response.ok) throw new PublicError(`Page returned HTTP ${response.status}.`)
        const page = await readPage(response, url)
        requestSignal.throwIfAborted()
        return { url: url.href, ...page }
      } finally {
        void response.body?.cancel().catch(() => {})
      }
    }
  } catch (error) {
    if (signal.aborted) throw new PublicError('Page request was cancelled.')
    if (timeout.aborted) throw new PublicError('Page request timed out.')
    if (error instanceof PublicError) throw error
    throw new PublicError('Could not retrieve the public page; the destination may be unavailable or disallowed.')
  }
}
