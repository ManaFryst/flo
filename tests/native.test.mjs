import test from 'node:test'
import assert from 'node:assert/strict'
import { consume, describe, openAI, payload } from '../src/provider.ts'

const type = 'function'
const tools = [{ type, function: { name: 'inspect', description: 'Inspect a value', parameters: { type: 'object' } } }]
const call = (id, name = 'inspect', args = '{}') => ({ id, type, function: { name, arguments: args } })
const json = choices => new Response(JSON.stringify(choices), { headers: { 'content-type': 'application/json' } })
const chunk = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] })
const calls = (...tool_calls) => chunk({ tool_calls })
const end = chunk({}, 'tool_calls')
const ignore = () => {}

function sse(...events) {
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\r\n\r\n`).join('')
  return new Response(new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(text)
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

test('native payload uses function definitions and retains tool exchange messages', () => {
  const messages = [
    { role: 'assistant', content: 'Checking', tool_calls: [call('call_1')] },
    { role: 'tool', content: 'Found it', tool_call_id: 'call_1' },
  ]
  assert.deepEqual(payload({ id: 'example' }, messages, { stream: true }, tools, 'auto'), {
    model: 'example', messages, stream: true, tools, tool_choice: 'auto',
    stream_options: { include_usage: true },
  })
  assert.deepEqual(payload({ id: 'example' }, [], { stream: false }, tools), {
    model: 'example', messages: [], stream: false, tools,
  })
  assert.deepEqual(payload({ id: 'example' }, [], { stream: true }, [], 'auto'), {
    model: 'example', messages: [], stream: true,
  })
})

test('interleaved indexed and ID-only fragments retain names, arguments, ordering, reasoning and usage', async () => {
  const out = []
  const response = sse(
    { model: 'actual', ...chunk({ reasoning_content: 'work' }) },
    calls({ index: 1, id: 'call_2', type, function: { name: 'in', arguments: '{"item":"' } }),
    calls({ index: 0, function: { name: 'ins' } }),
    calls({ index: 0, id: 'call_1', function: { name: 'pect', arguments: '{}' } }),
    calls({ id: 'call_3', type, function: { name: 'inspect', arguments: '{"id":' } }),
    calls({ id: 'call_2', function: { name: 'spect', arguments: '🧮"}' } }),
    calls({ id: 'call_3', function: { arguments: '3}' } }),
    chunk({ content: 'Checking.', reasoning: ' more work' }),
    end,
    { choices: [], usage: { prompt_tokens: 25, completion_tokens: 17, completion_tokens_details: { reasoning_tokens: 6 } } },
    '[DONE]',
  )
  assert.deepEqual(await consume(response, delta => out.push(delta), true), {
    calls: [call('call_1'), call('call_2', 'inspect', '{"item":"🧮"}'), call('call_3', 'inspect', '{"id":3}')],
    usage: { input: 25, output: 17, reasoning: 6 },
  })
  assert.deepEqual(out, [
    { content: '', reasoning: 'work', model: 'actual' },
    { content: 'Checking.', reasoning: ' more work', model: undefined },
  ])
})

test('nonstream honors native calls only and keeps raw arguments and accompanying content', async () => {
  const args = '{  "a": 1 }'
  const literal = JSON.stringify({ tool_calls: [call('in_text')] })
  const out = []
  const response = json({
    choices: [{ finish_reason: 'tool_calls', message: { content: literal, reasoning: 'work', tool_calls: [call('call_1', 'inspect', args), call('call_2')] } }],
    usage: { prompt_tokens: 0, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 0 } },
  })
  assert.deepEqual(await consume(response, delta => out.push(delta), false), {
    calls: [call('call_1', 'inspect', args), call('call_2')],
    usage: { input: 0, output: 10, reasoning: 0 },
  })
  assert.deepEqual(out, [{ content: literal, reasoning: 'work', model: undefined }])
  assert.deepEqual(await consume(sse(chunk({ content: literal }), chunk({}, 'stop')), ignore, true, true), { calls: [] })
})

test('native calls require a compatible terminal reason and complete, unambiguous fields', async () => {
  const partials = [
    [calls({ index: 0, ...call('call_1', 'inspect', '{"secret":') }), end],
    [calls({ index: 0, type, function: { name: 'inspect', arguments: '{}' } }), end],
    [calls({ index: 0, id: 'call_1', type, function: { arguments: '{}' } }), end],
    [calls({ index: 0, ...call('call_1') }), calls({ index: 0, id: 'call_2' }), end],
    [calls({ index: 0, ...call('call_1') }), calls({ index: 1, id: 'call_1' }), end],
    [calls({ index: 0, function: { name: 'inspect' } }, { id: 'call_1', function: { arguments: '{}' } }),
      calls({ index: 0, id: 'call_1' }), end],
    [calls({ index: 0, ...call('call_1') }), chunk({}, 'stop')],
    [end],
    [calls({ index: 0, ...call('call_1') })],
    [calls({ index: 0, ...call('call_1') }), end, calls({ index: 0, function: { arguments: ' ' } })],
  ]
  for (const events of partials) {
    await assert.rejects(consume(sse(...events, '[DONE]'), ignore, true),
      error => /incomplete or conflicting/.test(describe(error)) && !describe(error).includes('secret'))
  }
  const duplicates = json({
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call('call_1'), call('call_1')] } }],
  })
  await assert.rejects(consume(duplicates, ignore, false), /conflicting/)
})

test('length never yields calls, even with complete JSON arguments', async () => {
  await assert.rejects(consume(sse(calls({ index: 0, ...call('call_1') }), chunk({}, 'length')), ignore, true), /limit/)
  const choices = [{ finish_reason: 'length', message: { content: 'Partial answer' } }]
  await assert.rejects(consume(json({ choices }), ignore, false, true), /limit/)
  assert.deepEqual(await consume(json({ choices }), ignore, false), { calls: [] })
})

test('native accumulation bounds indices, names, IDs, call count and argument text', async () => {
  const oversized = [
    { index: 128, ...call('call_1') },
    { index: -1, ...call('call_1') },
    { index: 0, ...call('i'.repeat(257)) },
    { index: 0, ...call('call_1', 'a'.repeat(65)) },
    { index: 0, ...call('call_1', 'inspect', ' '.repeat(65_537)) },
  ]
  for (const part of oversized) await assert.rejects(consume(sse(calls(part), end), ignore, true), /conflicting/)

  const many = Array.from({ length: 129 }, (_, i) => call(`call_${i}`))
  await assert.rejects(consume(json({
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: many } }],
  }), ignore, false), /conflicting/)
})

test('adapter forwards the supplied fetcher and does not retry discovery outside it', async () => {
  const destination = { url: 'http://127.0.0.1:8000/v1', key: 'private', signal: AbortSignal.timeout(5_000) }
  const requests = []
  const fetcher = async (url, options) => {
    requests.push({ url, options })
    if (options.method === 'GET') return json({ data: [{ id: 'example' }] })
    return json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call('call_1')] } }] })
  }
  const [model] = await openAI.discover({ ...destination, fetcher })
  const req = { ...destination, fetcher, model, messages: [], generation: { stream: false }, tools, toolChoice: 'auto' }
  assert.deepEqual(await openAI.complete(req, ignore), { calls: [call('call_1')] })
  assert.deepEqual(requests.map(({ url }) => url), [
    'http://127.0.0.1:8000/v1/models', 'http://127.0.0.1:8000/v1/chat/completions',
  ])
  assert.equal(requests[1].options.headers.Authorization, 'Bearer private')
  assert.equal(requests[1].options.redirect, 'error')
  assert.deepEqual(JSON.parse(requests[1].options.body), payload(model, [], req.generation, tools, 'auto'))

  let attempts = 0
  await assert.rejects(openAI.discover({ ...destination, fetcher: async () => { attempts++; throw Error('private') } }),
    error => /unreachable/.test(describe(error)) && !describe(error).includes('private'))
  assert.equal(attempts, 1)

  await assert.rejects(openAI.complete({
    ...req, fetcher: async () => new Response('secret', { status: 422 }),
  }, ignore), error => /native function calling/.test(describe(error)) && !describe(error).includes('secret'))
  await assert.rejects(openAI.complete({ ...req, tools: undefined }, ignore), /native function calling/)
})

test('provider errors and legacy function calls report native compatibility without leaking payloads', async () => {
  for (const response of [
    json({ error: { message: 'secret' } }),
    sse({ error: 'secret' }),
    sse(chunk({ function_call: { name: 'secret', arguments: '{}' } }, 'function_call')),
  ]) {
    await assert.rejects(consume(response, ignore, true, true),
      error => /native function calling/.test(describe(error)) && !describe(error).includes('secret'))
  }
})
