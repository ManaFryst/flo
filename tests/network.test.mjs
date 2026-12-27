import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { destinationFetch, validateDestination } from '../server/network.ts'

async function localServer(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  await once(server, 'listening')
  return server.address().port
}

test('validates configured URLs without doing DNS lookup', t => {
  const lookup = t.mock.method(dns, 'lookup', () => assert.fail('unexpected DNS lookup'))
  for (const url of [
    'http://localhost:11434/v1',
    'http://127.0.0.1:1234',
    'http://[::1]:1234',
    'http://10.1.0.4',
    'http://172.31.0.5',
    'http://192.168.0.2',
    'http://100.64.0.10',
    'http://[fd7a:115c:a1e0::2]',
    'http://flo.tailnet.ts.net/mcp',
    'https://example.test/api',
    'https://8.8.8.8',
    'https://[2606:4700:4700::1111]',
  ]) {
    assert.equal(validateDestination(url).href, new URL(url).href, url)
  }
  assert.equal(lookup.mock.callCount(), 0)
})

test('rejects disallowed schemes, malformed authorities, credentials, query and fragments', () => {
  for (const url of [
    'ftp://localhost',
    'file:///etc/passwd',
    'http:localhost',
    'http:///localhost',
    ' http://localhost',
    'http://local\nhost',
    'http://localhost\\path',
    'http://localhost:',
    'http://localhost:65536',
    'http://local..host',
    'http://localhost/%xy',
    'https://sensitive:secret@example.test',
    'http://@localhost',
    'http://localhost/?',
    'http://localhost/?token=secret',
    'http://localhost/#',
    'http://localhost/#secret',
  ]) {
    assert.throws(() => validateDestination(url), { message: 'Invalid destination URL.' }, url)
  }
})

test('rejects public HTTP, metadata, and prohibited IPv4 and IPv6 addresses', () => {
  for (const url of [
    'http://8.8.8.8',
    'http://100.128.0.1',
    'http://[2606:4700:4700::1111]',
    'https://0.0.0.0',
    'https://169.254.169.254',
    'https://0xa9fea9fe',
    'https://2852039166',
    'https://100.100.100.200',
    'https://168.63.129.16',
    'https://metadata.google.internal.',
    'https://instance-data',
    'https://224.0.0.1',
    'https://255.255.255.255',
    'https://[::]',
    'https://[fe80::1]',
    'https://[ff02::1]',
    'https://[fd00:ec2::254]',
    'https://[fd20:ce::254]',
    'https://[::ffff:169.254.169.254]',
    'https://[::ffff:7f00:1]',
    'https://[64:ff9b::a9fe:a9fe]',
    'https://[2002:a9fe:a9fe::1]',
  ]) {
    assert.throws(() => validateDestination(url), { message: 'Destination address is not allowed.' }, url)
  }
})

test('works with a native Request and RequestInit and pins a private DNS answer', async t => {
  let observed
  const port = await localServer(t, async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    observed = { body, headers: request.headers, url: request.url, method: request.method }
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  })
  const lookup = t.mock.method(dns, 'lookup', async hostname => {
    assert.equal(hostname, 'flo.tailnet.ts.net')
    return [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
  })
  const base = `http://flo.tailnet.ts.net:${port}/mcp`
  const pinnedFetch = destinationFetch(base)
  const request = new Request(`${base}?session=42`, { method: 'POST', body: 'message' })
  const response = await pinnedFetch(request, {
    headers: {
      authorization: 'Bearer explicit',
      cookie: 'ambient=hidden',
      host: 'elsewhere.test',
      'proxy-authorization': 'Basic hidden',
      referer: 'https://elsewhere.test',
    },
  })

  assert.ok(response instanceof Response)
  assert.deepEqual(await response.json(), { ok: true })
  assert.equal(lookup.mock.callCount(), 1)
  assert.equal(observed.method, 'POST')
  assert.equal(observed.body, 'message')
  assert.equal(observed.url, '/mcp?session=42')
  assert.equal(observed.headers.host, `flo.tailnet.ts.net:${port}`)
  assert.equal(observed.headers.authorization, 'Bearer explicit')
  assert.equal(observed.headers.cookie, undefined)
  assert.equal(observed.headers['proxy-authorization'], undefined)
  assert.equal(observed.headers.referer, undefined)

  lookup.mock.mockImplementation(async () => [{ address: '169.254.169.254', family: 4 }])
  await assert.rejects(pinnedFetch(base), /Destination address is not allowed/)
  assert.equal(lookup.mock.callCount(), 2)
})

test('allows IPv4-only localhost, requires the same origin, and never follows redirects', async t => {
  const seen = []
  const port = await localServer(t, (request, response) => {
    seen.push(request.url)
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/forbidden?token=hidden' }).end()
    } else {
      response.end('ok')
    }
  })
  const base = `http://localhost:${port}`
  const pinnedFetch = destinationFetch(base)
  assert.equal(await (await pinnedFetch(new URL('/different-path', base))).text(), 'ok')
  await assert.rejects(pinnedFetch(`http://127.0.0.1:${port}`), /does not match configuration/)
  await assert.rejects(pinnedFetch(`${base}/#`), /Invalid destination URL/)
  await assert.rejects(pinnedFetch(`${base}/redirect`, { redirect: 'manual' }), {
    message: 'Destination request failed.',
  })
  assert.deepEqual(seen, ['/different-path', '/redirect'])
})

test('rejects any disallowed DNS answer before contacting even an allowed local server', async t => {
  let contacts = 0
  const port = await localServer(t, (_request, response) => {
    contacts++
    response.end()
  })
  const base = `http://private.test:${port}`
  const lookup = t.mock.method(dns, 'lookup', async () => [])
  for (const { address, family } of [
    { address: '8.8.8.8', family: 4 },
    { address: '100.100.100.200', family: 4 },
    { address: '::ffff:127.0.0.1', family: 6 },
    { address: 'fe80::1', family: 6 },
  ]) {
    lookup.mock.mockImplementation(async () => [{ address: '127.0.0.1', family: 4 }, { address, family }])
    await assert.rejects(destinationFetch(base)(base), /Destination address is not allowed/)
  }
  lookup.mock.mockImplementation(async () => { throw new Error('sensitive resolver details') })
  await assert.rejects(destinationFetch(base)(base), { message: 'Destination name could not be resolved.' })
  assert.equal(contacts, 0)
})

test('honors AbortSignal during pending DNS resolution and response streaming', async t => {
  const lookup = t.mock.method(dns, 'lookup', () => new Promise(() => {}))
  const base = 'http://private.test'
  const pending = new AbortController()
  const resolving = destinationFetch(base)(base, { signal: pending.signal })
  pending.abort(new Error('sensitive abort reason'))
  await assert.rejects(resolving, { name: 'AbortError', message: 'Destination request was aborted.' })
  assert.equal(lookup.mock.callCount(), 1)

  const port = await localServer(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: ready\n\n')
  })
  const streaming = new AbortController()
  const local = `http://127.0.0.1:${port}`
  const response = await destinationFetch(local)(local, { signal: streaming.signal })
  const reader = response.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: ready\n\n')
  streaming.abort()
  await assert.rejects(reader.read(), { name: 'AbortError' })
})
