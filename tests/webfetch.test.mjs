import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { Agent, MockAgent } from 'undici'
import { destinationFetch } from '../server/network.ts'
import { PublicError } from '../server/persistence.ts'
import { fetchTool, publicUrl, webFetch } from '../server/webfetch.ts'

const publicAddress = { address: '93.184.216.34', family: 4 }
const pageUrl = 'https://docs.example.com/guide/'
const request = (url = pageUrl, signal = new AbortController().signal) => webFetch({ url }, signal)

function mockFetch(t, handler) {
  const lookup = t.mock.method(dns, 'lookup', async () => [publicAddress])
  const fetch = t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.ok(options.dispatcher instanceof Agent)
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.referrerPolicy, 'no-referrer')
    const headers = new Headers(options.headers)
    for (const name of ['cookie', 'authorization', 'proxy-authorization', 'referer']) {
      assert.equal(headers.has(name), false)
    }
    return handler(url, options)
  })
  return { lookup, fetch }
}

test('validates public references without DNS and rejects credentials and nonpublic literals', t => {
  const lookup = t.mock.method(dns, 'lookup', () => assert.fail('unexpected DNS lookup'))
  assert.equal(fetchTool.name, 'web_fetch')
  for (const url of [
    'http://docs.example.com/?section=two',
    'http://8.8.8.8',
    'http://[2606:4700:4700::1111]/',
    'https://bücher.de/',
  ]) assert.equal(publicUrl(url).href, new URL(url).href, url)

  for (const url of [
    'file:///etc/hosts',
    'http://localhost.',
    'http://localhost.example.local',
    'https://internal',
    'https://host.internal.',
    'https://metadata.goog.',
    'https://metadata.google.internal.',
    'https://host.home.arpa',
    'https://node.example.ts.net.',
    'http://127.0.0.1',
    'http://127.1',
    'http://0177.0.0.1',
    'http://2130706433',
    'http://0xa9fea9fe',
    'http://8.8.2056',
    'http://10.0.0.1',
    'http://172.16.1.1',
    'http://192.168.1.1',
    'http://169.254.169.254',
    'https://168.63.129.16',
    'http://100.100.100.200',
    'http://100.64.0.1',
    'http://198.18.0.1',
    'http://192.0.2.1',
    'http://224.0.0.1',
    'http://[::]',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:8.8.8.8]',
    'http://[64:ff9b::a9fe:a9fe]',
    'http://[2001::2]',
    'http://[2001:db8::1]',
    'http://[2002:7f00:1::]',
    'http://[3fff::1]',
    'http://[fe80::1%25eth0]',
    'http://[fd7a:115c:a1e0::1]',
    'http://[ff02::1]',
    'https://user:secret@example.com',
    'http://example.com/?apiKey=secret',
    'http://example.com/?section=2;%2561ccess%5Ftoken=secret',
    'http://example.com/?search%5Bpassword%5D=secret',
    'http://example.com/?X-Amz-Signature=secret',
    'http://example.com/?sig=secret',
  ]) assert.throws(() => publicUrl(url), PublicError, url)
  assert.equal(lookup.mock.callCount(), 0)
})

test('refuses all mixed public and private DNS answers before dispatch', async t => {
  const { lookup, fetch } = mockFetch(t, () => assert.fail('unexpected request'))
  for (const address of ['127.0.0.1', '100.100.100.200', '169.254.169.254', '192.0.2.1']) {
    lookup.mock.mockImplementation(async () => [publicAddress, { address, family: 4 }])
    await assert.rejects(request(), PublicError)
  }
  for (const address of ['::ffff:8.8.8.8', 'fd7a:115c:a1e0::1', '2001:db8::1']) {
    lookup.mock.mockImplementation(async () => [publicAddress, { address, family: 6 }])
    await assert.rejects(request(), PublicError)
  }
  lookup.mock.mockImplementation(async () => { throw new Error('private resolver diagnostic') })
  await assert.rejects(request(), error => error instanceof PublicError && !error.message.includes('diagnostic'))
  assert.equal(fetch.mock.callCount(), 0)
})

test('configured public-only clients reject private DNS without a recoverable transport error', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }])
  const fetch = t.mock.method(globalThis, 'fetch', (outgoing, options) => {
    assert.equal(outgoing.headers.get('authorization'), 'Bearer explicit')
    assert.equal(options.redirect, 'error')
    return new Response('provider response')
  })
  const provider = destinationFetch(pageUrl, true)
  await assert.rejects(provider(pageUrl), error => error instanceof PublicError
    && error.message === 'Destination address is not allowed.')
  assert.equal(fetch.mock.callCount(), 0)
  lookup.mock.mockImplementation(async () => [publicAddress])
  const response = await provider(`${pageUrl}?limit=2`, { headers: { authorization: 'Bearer explicit' } })
  assert.equal(await response.text(), 'provider response')
})

test('validates every redirect and renders structured, inert HTML', async t => {
  const seen = []
  const { lookup } = mockFetch(t, url => {
    seen.push(url.href)
    if (seen.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://content.example.org/intro/', 'set-cookie': 'identity=private' },
      })
    }
    return new Response(`<!doctype html>
      <title>Useful &amp; public</title>
      <base href="https://bad.example.org/">
      <nav>NAVIGATION</nav><main>
      <h1>Getting started</h1><p>Read <a href="../next/?view=full">next steps</a>.</p>
      <h2>Details</h2><ul><li>First</li><li>Second</li></ul>
      <p>Raw &lt;script&gt; and [markup](javascript:example).</p>
      <a href="javascript:example">Inert label</a>
      <a href="http://127.0.0.1/">Private label</a>
      <a href="?token=hidden">Signed label</a>
      <script>SCRIPT</script><style>STYLES</style><svg><text>SVG</text></svg>
      <iframe src="https://other.example.org/">IFRAME</iframe>
      <div hidden>HIDDEN</div><form><input value="FORM"></form>
      <pre><code>example()</code></pre>
      </main>`, { headers: { 'content-type': 'text/html; charset=UTF-8' } })
  })
  const page = await request()
  assert.deepEqual(seen, [pageUrl, 'https://content.example.org/intro/'])
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), ['docs.example.com', 'content.example.org'])
  assert.equal(page.title, 'Useful & public')
  assert.equal(page.url, seen[1])
  assert.equal(page.truncated, false)
  assert.match(page.text, /^# Getting started\n/)
  assert.match(page.text, /\[next steps\]\(<https:\/\/content\.example\.org\/next\/\?view=full>\)/)
  assert.match(page.text, /## Details\n\n- First\n- Second/)
  assert.match(page.text, /```[^\S\n]*\nexample\(\)\n```/)
  assert.match(page.text, /\\<script\\>/)
  assert.match(page.text, /Inert label/)
  assert.match(page.text, /Private label/)
  assert.match(page.text, /Signed label/)
  assert.doesNotMatch(page.text, /NAVIGATION|SCRIPT|STYLES|SVG|IFRAME|HIDDEN|FORM|bad\.example|127\.0\.0\.1|token=hidden/)
})

test('blocks invalid redirect locations, checks new DNS answers, and caps redirect chains', async t => {
  let location
  const { lookup, fetch } = mockFetch(t, () => new Response(null, { status: 302, headers: { location } }))
  for (location of ['//127.1/', 'https://user:secret@example.org/', 'file:///etc/hosts', '/?auth_token=secret']) {
    await assert.rejects(request(), { message: 'Page redirects to an invalid or disallowed URL.' })
  }
  assert.equal(fetch.mock.callCount(), 4)

  location = 'https://another.example.org/'
  lookup.mock.mockImplementation(async hostname => hostname === 'another.example.org'
    ? [{ address: '100.64.2.3', family: 4 }]
    : [publicAddress])
  await assert.rejects(request(), PublicError)
  assert.equal(fetch.mock.callCount(), 5)

  location = '/repeat'
  await assert.rejects(request(), /redirect limit/)
  assert.equal(fetch.mock.callCount(), 11)
})

test('applies caller URL validation before the initial and redirected requests', async t => {
  const { lookup, fetch } = mockFetch(t,
    () => new Response(null, { status: 302, headers: { location: '/secret-path' } }))
  const seen = []
  const signal = new AbortController().signal
  const validate = url => {
    seen.push(url.href)
    if (url.pathname === '/secret-path') throw new PublicError('URL contains restricted data.')
  }
  await assert.rejects(webFetch({ url: new URL('/secret-path', pageUrl).href }, signal, validate),
    { message: 'URL contains restricted data.' })
  assert.equal(lookup.mock.callCount(), 0)
  await assert.rejects(webFetch({ url: pageUrl }, signal, validate), { message: 'URL contains restricted data.' })
  assert.deepEqual(seen, ['https://docs.example.com/secret-path', pageUrl, 'https://docs.example.com/secret-path'])
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(lookup.mock.callCount(), 1)
})

test('reports unsupported types, compression, downloads and script-only pages safely', async t => {
  let response
  mockFetch(t, () => response)
  response = new Response('<pdf>', { headers: { 'content-type': 'application/pdf' } })
  await assert.rejects(request(), /Unsupported response type/)
  response = new Response('data', { headers: { 'content-type': 'text/plain', 'content-encoding': 'unknown' } })
  await assert.rejects(request(), /Unsupported response compression/)
  response = new Response('data', { headers: { 'content-type': 'text/plain', 'content-disposition': 'attachment' } })
  await assert.rejects(request(), /Downloads are not supported/)
  response = new Response('<noscript>Enable JavaScript</noscript><div id="app"></div><script src="/app.js"></script>',
    { headers: { 'content-type': 'text/html' } })
  await assert.rejects(request(), /requires JavaScript/)
  response = new Response('private response body', { status: 403 })
  await assert.rejects(request(), { message: 'Page returned HTTP 403.' })
})

test('bounds decoded bodies and cancels an unfinished stream', async t => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('Readable text.\n' + 'a'.repeat(560_000)))
    },
    cancel() { cancelled = true },
  })
  mockFetch(t, () => new Response(stream, { headers: { 'content-type': 'text/plain' } }))
  const page = await request()
  assert.match(page.text, /^Readable text\.\n/)
  assert.equal(page.text.length, 24_000)
  assert.equal(page.truncated, true)
  assert.equal(cancelled, true)
})

test('decodes gzip through the HTTP transport', async t => {
  t.mock.method(dns, 'lookup', async () => [publicAddress])
  const agent = new MockAgent()
  t.after(() => agent.close())
  agent.disableNetConnect()
  agent.get('https://docs.example.com').intercept({ path: '/guide/', method: 'GET' })
    .reply(200, gzipSync('A compressed paragraph.'), {
      headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
    })
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url, options) => fetch(url, { ...options, dispatcher: agent }))
  assert.deepEqual(await request(), { url: pageUrl, text: 'A compressed paragraph.', truncated: false })
  agent.assertNoPendingInterceptors()
})

test('honors cancellation during DNS and enforces a request deadline', async t => {
  const { lookup, fetch } = mockFetch(t, () => assert.fail('unexpected request'))
  lookup.mock.mockImplementation(() => new Promise(() => {}))
  const caller = new AbortController()
  const cancelled = request(pageUrl, caller.signal)
  caller.abort(new Error('private abort reason'))
  await assert.rejects(cancelled, { message: 'Page request was cancelled.' })

  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 12_000)
    return deadline.signal
  })
  const pending = request()
  deadline.abort()
  await assert.rejects(pending, { message: 'Page request timed out.' })
  assert.equal(fetch.mock.callCount(), 0)
})
