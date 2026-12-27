import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { test } from 'node:test'
import { PublicError } from '../server/persistence.ts'
import { search, testSearch } from '../server/search.ts'

const exa = { primary: 'exa', fallback: 'none' }
const tinyfish = { primary: 'tinyfish', fallback: 'none', key: 'synthetic-fixture-key' }
const publicQuery = { query: 'Node.js documentation test runner', limit: 2 }
const nodeUrl = 'https://nodejs.org/api/test.html'
const signal = () => new AbortController().signal

test('unsupported filters fail before dispatch',async t=>{
  const request=mockNetwork(t,()=>assert.fail('No unfiltered search'))
  for (const option of [{domains:['example.org']},{freshness:'week'}]) {
    await assert.rejects(search(exa,{...publicQuery,...option},signal()),/do not support/)
  }
  assert.equal(request.mock.calls.length,0)
})
const testSchema = {
  type: 'object',
  properties: { query: { type: 'string' }, numResults: { type: 'number' }, objective: { type: 'string' } },
  required: ['query', 'objective'],
  additionalProperties: false,
}

function mockNetwork(t, handler) {
  t.mock.method(dns, 'lookup', async () => [{ address: '1.1.1.1', family: 4 }])
  return t.mock.method(globalThis, 'fetch', handler)
}

function exaHandler(call) {
  return async request => {
    const url = new URL(request.url)
    assert.equal(url.origin, 'https://mcp.exa.ai')
    assert.equal(url.pathname, '/mcp')
    assert.equal(url.searchParams.get('tools'), 'web_search_exa')
    assert.equal(request.headers.has('authorization'), false)
    if (request.method === 'GET') return new Response(null, { status: 405 })
    const message = await request.json()
    const { id, method, params } = message
    const reply = result => Response.json({ jsonrpc: '2.0', id, result })
    switch (method) {
      case 'initialize': return reply({
        protocolVersion: params.protocolVersion,
        serverInfo: { name: 'exa', version: '1.0.0' },
        capabilities: { tools: {} },
      })
      case 'tools/list': return reply({ tools: [{ name: 'web_search_exa', inputSchema: testSchema }] })
      case 'tools/call': return call(params, reply)
      default: return new Response(null, { status: 202 })
    }
  }
}

test('discovers and calls only web_search_exa, then normalizes labeled results', async t => {
  mockNetwork(t, exaHandler((params, reply) => {
    assert.equal(params.name, 'web_search_exa')
    assert.deepEqual(Object.keys(params.arguments).sort(), ['numResults', 'objective', 'query'])
    assert.equal(params.arguments.query, publicQuery.query)
    assert.equal(params.arguments.numResults, 2)
    assert.match(params.arguments.objective, /official public sources/)
    return reply({ content: [{ type: 'text', text: [
      `Title: Test runner\nURL: ${nodeUrl}\nPublished: N/A\nAuthor: N/A\nHighlights:\nRun a test.`,
      'Title: Local\nURL: http://localhost/admin\nPublished: N/A',
      `Title: Duplicate\nURL: ${nodeUrl}#notes`,
      'Title: Learn\nURL: https://nodejs.org/learn/test-runner/using-test-runner\nPublished: 2025-09-12\nText: Start here.',
    ].join('\n\n---\n\n') }] })
  }))
  const { provider, results } = await search(exa, publicQuery, signal())
  assert.equal(provider, 'exa')
  assert.deepEqual(results.map(({ url }) => url), [nodeUrl, 'https://nodejs.org/learn/test-runner/using-test-runner'])
  assert.equal(results[0].description, 'Run a test.')
  assert.equal(results[1].published, '2025-09-12')
})

test('TinyFish uses only the documented search endpoint and requires a tested key for ordinary requests', async t => {
  const request = mockNetwork(t, async request => {
    const url = new URL(request.url)
    assert.equal(url.origin, 'https://api.search.tinyfish.ai')
    assert.equal(url.pathname, '/')
    assert.deepEqual([...url.searchParams.keys()], ['query'])
    assert.match(url.searchParams.get('query'), /^Node\.js/)
    assert.equal(request.method, 'GET')
    assert.equal(request.headers.get('x-api-key'), tinyfish.key)
    return Response.json({ results: [
      { title: 'Unsafe', url: 'https://user:password@example.com/private' },
      { title: 'Unsafe', url: 'https://example.com/?access_token=fixture' },
      { title: 'Test runner', url: nodeUrl, snippet: 'x'.repeat(1000), date: '2025-01-01' },
    ] })
  })
  await assert.rejects(search(tinyfish, publicQuery, signal()), { message: /Test the TinyFish API key/ })
  assert.equal(request.mock.calls.length, 0)
  assert.equal(await testSearch(tinyfish, 'tinyfish', signal()), 'TinyFish connection verified.')
  const { results } = await search({ ...tinyfish, tested: true }, publicQuery, signal())
  assert.equal(results.length, 1)
  assert.equal(results[0].url, nodeUrl)
  assert.equal(results[0].description.length, 600)
  assert.equal(results[0].published, '2025-01-01')
  assert.equal(request.mock.calls.length, 2)
})

test('Exa MCP rate-limit metadata and HTTP status trigger only a ready fallback', async t => {
  let useHttp = false
  let tinyfishCalls = 0
  const handleExa = exaHandler((_params, reply) => useHttp
    ? new Response('Private upstream detail', { status: 429 })
    : reply({
      isError: true, _meta: { 'ai.exa/rateLimited': true },
      content: [{ type: 'text', text: 'Private upstream detail' }],
    }))
  mockNetwork(t, request => {
    if (new URL(request.url).hostname === 'mcp.exa.ai') return handleExa(request)
    tinyfishCalls++
    return Response.json({ results: [{ url: nodeUrl }] })
  })
  const config = { ...exa, fallback: 'tinyfish', key: tinyfish.key }
  await assert.rejects(search(config, publicQuery, signal()), { message: 'Exa rate limit reached.' })
  assert.equal(tinyfishCalls, 0)
  for (const http of [false, true]) {
    useHttp = http
    const result = await search({ ...config, tested: true }, publicQuery, signal())
    assert.equal(result.provider, 'tinyfish')
    assert.equal(result.note, 'Exa rate limit reached. Used TinyFish instead.')
    assert.equal(result.results[0].url, nodeUrl)
  }
  assert.equal(tinyfishCalls, 2)
})

test('TinyFish auth errors, invalid responses and valid empty searches do not retry', async t => {
  let response
  const request = mockNetwork(t, () => response)
  const config = { ...tinyfish, tested: true, fallback: 'exa' }
  response = new Response(tinyfish.key, { status: 401 })
  await assert.rejects(search(config, publicQuery, signal()), error =>
    error instanceof PublicError && error.message === 'TinyFish authentication failed.')
  response = Response.json({ response: 'unexpected' })
  await assert.rejects(search(config, publicQuery, signal()), { message: /unsupported search response/ })
  response = Response.json({ results: [] })
  assert.deepEqual(await search(config, publicQuery, signal()), { provider: 'tinyfish', results: [] })
  response = new Response(JSON.stringify({ results: [{ url: nodeUrl, snippet: 'x'.repeat(524288) }] }))
  await assert.rejects(search(config, publicQuery, signal()), { message: /unsupported search response/ })
  assert.equal(request.mock.calls.length, 4)
})

test('sensitive inputs are stopped before network access', async t => {
  const request = mockNetwork(t, () => assert.fail('Do not send the query'))
  const config = { ...exa, fallback: 'tinyfish', key: tinyfish.key, tested: true }
  for (const query of [
    'search pat@example.com', 'search pat%40example.com', 'password=fixture',
    'Bearer fixture', 'help with /home/example/private.txt', 'lookup https://host.internal',
    'look up 192.168.0.5', 'search ' + tinyfish.key, 'search\nattached chat',
  ]) {
    await assert.rejects(search(config, { query }, signal()), { message: /cannot contain private information/ })
  }
  assert.equal(request.mock.calls.length, 0)
})

test('cancellation during Exa connection settles with a safe error without trying another provider', async t => {
  let requestStarted
  const started = new Promise(resolve => { requestStarted = resolve })
  const request = mockNetwork(t, request => new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('Internal transport details.')), { once: true })
    requestStarted()
  }))
  const controller = new AbortController()
  const pending = search({ ...exa, fallback: 'tinyfish', key: tinyfish.key, tested: true }, publicQuery, controller.signal)
  await started
  controller.abort('A private reason')
  await assert.rejects(pending, { message: 'Web search was cancelled.' })
  assert.equal(request.mock.calls.length, 1)
})
