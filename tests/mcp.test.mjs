import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { connectMcp, validateConfig } from '../server/mcp.ts'
import { startMockHttp } from './fixtures/mcp-mock.mjs'

const fixture = fileURLToPath(new URL('./fixtures/mcp-mock.mjs', import.meta.url))
const noop = () => {}
const base = { id: 'mock', name: 'Mock', timeout: 3, enabled: true }
const stdio = (...args) => ({ ...base, transport: 'stdio', command: process.execPath, args: [fixture, ...args] })
const http = url => ({ ...base, transport: 'http', url })
const invoke = (connection, name, args = {}) => connection.call(name, args, new AbortController().signal, 1000)
const content = result => result.content[0].text

test('MCP configuration rejects invalid commands, values, destinations and protocol-controlled headers', () => {
  for (const overrides of [
    { command: '' }, { command: 'node\0' }, { cwd: {} }, { args: 'a' }, { args: [2] }, { args: ['\0'] },
    { env: ['secret'] }, { env: { 'A=B': 'secret' } }, { env: { VALUE: 'secret\0' } }, { timeout: Infinity },
  ]) {
    assert.throws(() => validateConfig({ ...stdio(), ...overrides }), { message: /^Invalid MCP/ })
  }
  for (const overrides of [
    { url: 'file:///tmp/secret' }, { url: 'http://user:secret@localhost/mcp' }, { url: 'http://localhost/mcp#secret' },
    { token: 'secret\n' }, { headers: { 'Not Valid': 'secret' } }, { headers: { Host: 'secret' } },
    { headers: { Connection: 'secret' } }, { headers: { 'Transfer-Encoding': 'secret' } },
    { headers: { 'MCP-Protocol-Version': 'secret' } }, { headers: { 'MCP-Session-Id': 'secret' } },
    { headers: { 'X-Key': 'secret', 'x-key': 'secret' } }, { headers: { 'X-Key': 'secret\r\n' } },
    { token: 'valid', headers: { AUTHORIZATION: 'secret' } },
  ]) {
    assert.throws(() => validateConfig({ ...http('http://127.0.0.1/mcp'), ...overrides }), {
      message: /^Invalid MCP[^:]*\.$/,
    })
  }
  validateConfig({ ...stdio(), env: { EMPTY_VALUE: '' } })
  validateConfig({ ...http('http://127.0.0.1/mcp'), token: 'a-static.token', headers: { 'X-Key': 'abc' } })
  validateConfig({ ...http('http://127.0.0.1/mcp'), token: '', headers: { Authorization: 'Basic abc' } })
})

test('stdio uses literal arguments and a minimal environment, lists pages, notifies and disconnects', { timeout: 10_000 }, async t => {
  const saved = process.env.FLO_MCP_PARENT_TEST_SECRET
  process.env.FLO_MCP_PARENT_TEST_SECRET = 'should-not-be-visible'
  t.after(() => {
    if (saved === undefined) delete process.env.FLO_MCP_PARENT_TEST_SECRET
    else process.env.FLO_MCP_PARENT_TEST_SECRET = saved
  })
  const literals = ['$(echo unsafe)', '; echo unsafe', 'two words', '', '*', '"double quotes"']
  const cwd = fileURLToPath(new URL('./fixtures', import.meta.url))
  const changed = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const connection = await connectMcp({
    ...stdio('stdio', ...literals), cwd, env: { FLO_MCP_FIXTURE_VALUE: 'configured' },
  }, changed.resolve, closed.resolve)
  t.after(connection.close)
  assert.deepEqual((await connection.list()).map(tool => tool.name), ['echo', 'add', 'wait', 'change_tools', 'fail', 'launch_info', 'disconnect'])
  assert.deepEqual(JSON.parse(content(await invoke(connection, 'launch_info'))), {
    args: literals, cwd, configured: 'configured', inherited: null,
  })
  assert.equal(content(await invoke(connection, 'echo', { text: 'hi' })), 'hi')
  assert.equal((await invoke(connection, 'fail')).isError, true)
  await assert.rejects(invoke(connection, 'unknown'), { message: 'MCP tool call failed.' })
  await invoke(connection, 'change_tools')
  await changed.promise
  assert.ok((await connection.list()).some(tool => tool.name === 'extra'))
  await assert.rejects(invoke(connection, 'disconnect'), { message: 'MCP connection closed.' })
  await closed.promise
  await assert.rejects(connection.list(), { message: 'MCP connection closed.' })
})

test('stdio no-tools capability, pagination cycle, handshake timeout, spawn failure and stderr suppression', { timeout: 10_000 }, async t => {
  const noTools = await connectMcp(stdio('no-tools'), noop, noop)
  t.after(noTools.close)
  assert.deepEqual(await noTools.list(), [])
  assert.equal(noTools.close(), noTools.close())
  await noTools.close()
  const cycle = await connectMcp(stdio('cycle'), noop, noop)
  t.after(cycle.close)
  await assert.rejects(cycle.list(), { message: 'Could not list MCP tools.' })
  await assert.rejects(connectMcp({ ...stdio(), command: 'missing-flo-fixture-command-secret' }, noop, noop), {
    message: 'Could not connect to MCP server.',
  })
  await assert.rejects(connectMcp({ ...stdio('hang'), timeout: 0.1 }, noop, noop), { message: 'MCP request timed out.' })
  const harness = spawn(process.execPath, ['--input-type=module', '-e', `
    import { connectMcp } from './server/mcp.ts';
    try { await connectMcp(JSON.parse(process.argv[1]), () => {}, () => {}); }
    catch (error) { console.log(error.message); }
  `, JSON.stringify(stdio('broken'))])
  let stdout = ''
  let stderr = ''
  harness.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  harness.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const [code] = await once(harness, 'close')
  assert.equal(code, 0)
  assert.equal(stdout.trim(), 'MCP connection closed.')
  assert.equal(stderr, '')
})

test('Streamable HTTP negotiates an older revision, sends auth/headers, handles SSE and ends its session', { timeout: 10_000 }, async t => {
  assert.equal(LATEST_PROTOCOL_VERSION, '2025-11-25')
  assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2025-03-26'))
  const requests = []
  const listening = Promise.withResolvers()
  const mock = await startMockHttp({
    protocolVersion: '2025-03-26',
    inspect(req, _res, message) {
      requests.push({ method: req.method, headers: req.headers, message })
      if (req.method === 'GET') listening.resolve()
    },
  })
  t.after(mock.close)
  const changed = Promise.withResolvers()
  let closed = 0
  const connection = await connectMcp({ ...http(mock.url), token: 'fixture-token', headers: { 'X-Key': 'fixture-key' } },
    changed.resolve, () => { closed += 1 })
  t.after(connection.close)
  await listening.promise
  assert.deepEqual(requests[0].message.params.capabilities, {})
  assert.equal(requests[0].message.params.protocolVersion, '2025-11-25')
  assert.equal((await connection.list()).length, 5)
  assert.equal(content(await invoke(connection, 'add', { a: 2, b: 3 })), '5')
  await invoke(connection, 'change_tools')
  await changed.promise
  await connection.close()
  assert.equal(closed, 0)
  assert.equal(requests.filter(request => request.method === 'DELETE').length, 1)
  for (const [index, { headers }] of requests.entries()) {
    assert.equal(headers.authorization, 'Bearer fixture-token')
    assert.equal(headers['x-key'], 'fixture-key')
    if (index !== 0) {
      assert.equal(headers['mcp-protocol-version'], '2025-03-26')
      assert.ok(headers['mcp-session-id'])
    }
  }
})

test('Streamable HTTP cancels and times out calls, and reports session expiry without replaying calls', { timeout: 10_000 }, async t => {
  const waiting = Promise.withResolvers()
  const cancellation = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let expire = false
  let calls = 0
  const mock = await startMockHttp({
    observe(event) {
      if (event.method === 'call' && event.name === 'wait') waiting.resolve()
      if (event.method === 'cancel') cancellation.resolve(event.reason)
    },
    inspect(req, res, message) {
      if (message?.method === 'tools/call') calls += 1
      if (expire && message?.method === 'tools/call') {
        res.writeHead(404).end('secret expired session details')
        return true
      }
    },
  })
  t.after(mock.close)
  const connection = await connectMcp(http(mock.url), noop, closed.resolve)
  t.after(connection.close)
  const controller = new AbortController()
  const pending = connection.call('wait', { ms: 1000 }, controller.signal, 2000)
  await waiting.promise
  controller.abort('secret abort reason')
  await assert.rejects(pending, { message: 'MCP request was cancelled.' })
  assert.doesNotMatch(String(await cancellation.promise), /secret/)
  await assert.rejects(connection.call('wait', { ms: 500 }, new AbortController().signal, 70), { message: 'MCP request timed out.' })
  expire = true
  await assert.rejects(invoke(connection, 'echo', { text: 'once' }), { message: 'MCP connection closed.' })
  await closed.promise
  assert.equal(calls, 3)
  await assert.rejects(connection.list(), { message: 'MCP connection closed.' })
})

test('Streamable HTTP surfaces safe auth errors and does not follow same-origin redirects or OAuth challenges', { timeout: 10_000 }, async t => {
  const requests = []
  const mock = await startMockHttp({
    inspect(req, res) {
      requests.push(req.url)
      if (req.url === '/mcp') res.writeHead(307, { location: '/redirected' }).end()
      else if (req.url === '/auth') {
        res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="/metadata"' }).end('fixture-token')
      } else res.writeHead(404).end()
      return true
    },
  })
  t.after(mock.close)
  await assert.rejects(connectMcp({ ...http(mock.url), token: 'fixture-token' }, noop, noop), {
    message: 'Could not connect to MCP server.',
  })
  await assert.rejects(connectMcp({ ...http(new URL('/auth', mock.url).href), token: 'fixture-token' }, noop, noop), {
    message: 'MCP server authentication failed. OAuth is not supported.',
  })
  assert.deepEqual(requests, ['/mcp', '/auth'])
})

test('Streamable HTTP rejects an unsupported protocol revision and ignores unadvertised notifications', { timeout: 10_000 }, async t => {
  const unknown = await startMockHttp({ protocolVersion: '1900-01-01' })
  t.after(unknown.close)
  await assert.rejects(connectMcp(http(unknown.url), noop, noop), { message: 'Could not connect to MCP server.' })
  const mock = await startMockHttp({ notify: false })
  t.after(mock.close)
  let changes = 0
  const connection = await connectMcp(http(mock.url), () => { changes += 1 }, noop)
  t.after(connection.close)
  await invoke(connection, 'change_tools')
  await delay(30)
  assert.equal(changes, 0)
})

test('Streamable HTTP reports a lost notification stream without reconnecting', { timeout: 10_000 }, async t => {
  const changed = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let gets = 0
  const mock = await startMockHttp({
    inspect(req) { if (req.method === 'GET') gets += 1 },
  })
  const connection = await connectMcp(http(mock.url), changed.resolve, closed.resolve)
  t.after(connection.close)
  try {
    await connection.list()
    await invoke(connection, 'change_tools')
    await changed.promise
  } finally {
    await mock.close()
  }
  await closed.promise
  await assert.rejects(connection.list(), { message: 'MCP connection closed.' })
  assert.equal(gets, 1)
})
