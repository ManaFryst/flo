import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, instructions } from '../server/agent.ts'
import {modeInstructions} from '../server/modes.ts'
import {Context} from '../server/context.ts'
import { Files, Journal, PublicError, active } from '../server/persistence.ts'
import { Registry } from '../server/registry.ts'
import { defaults } from '../src/agentTypes.ts'

const spec = {
  name: 'lookup/item',
  description: 'Look up an item',
  inputSchema: {
    type: 'object',
    properties: {
      item: { type: 'integer' },
      marker: { type: 'string', writeOnly: true },
    },
    required: ['item'],
    additionalProperties: false,
  },
}
const textResult = text => ({ content: [{ type: 'text', text }] })
const reply = (...calls) => ({ calls })
const call = (id, tool, args) => ({
  id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) },
})
const history = [{ role: 'user', content: 'Find it.' }]

function scenario({ registry = new Registry(), infer = [], emit, checkpoint, ...overrides } = {}) {
  const events = []
  const records = []
  const requests = []
  const agent = new Agent({
    id: 'run', provider: 'mock', model: 'configured', prompt: 'Be concise.', history, useTools: true,
    registry, secrets: [],
    represent: (messages, tools) => ({ messages, tools }),
    describe: () => 'Inference failed.',
    infer: async (messages, tools, signal, update) => {
      const index = requests.length
      requests.push(structuredClone({ messages, tools }))
      const step = infer[index]
      return typeof step === 'function' ? step({ signal, update }) : step ?? reply()
    },
    emit: event => { events.push(structuredClone(event)); emit?.(event) },
    checkpoint: record => { records.push(structuredClone(record)); checkpoint?.(record) },
    ...overrides,
    limits: { ...defaults, ...overrides.limits },
  })
  return { agent, events, records, requests }
}

function mockTool(registry, invoke, permission = 'ask') {
  const [tool] = registry.attach('mock-server', 'Mock server', [spec], invoke)
  return permission === 'ask' ? tool : registry.set(tool, true, permission)
}

function tempFiles(t) {
  const directory = mkdtempSync(join(tmpdir(), 'flo-agent-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return new Files(directory)
}

test('the run sends system guidance and stable native definitions, then checkpoints sequential calls before dispatch', async () => {
  const registry = new Registry()
  const started = Array.from({ length: 2 }, () => Promise.withResolvers())
  const results = Array.from({ length: 2 }, () => Promise.withResolvers())
  const invocation = []
  const tool = mockTool(registry, async (name, args, signal, timeout) => {
    const index = invocation.length
    invocation.push({ name, args, signal, timeout, checkpoint: records.at(-1) })
    started[index].resolve()
    return results[index].promise
  }, 'allow')
  registry.attach('second-server', 'Second server', [{ ...spec, name: 'aardvark' }], async () => textResult('unused'))
  const calls = [call('first', tool, { item: 2 }), call('second', tool, { item: 1 })]
  const usage = { input: 12, output: 5, reasoning: 2 }
  const { agent, events, records, requests } = scenario({
    registry,
    infer: [
      ({ update }) => {
        update({ content: 'I will look.', reasoning: 'Private step', model: 'actual' })
        return { calls, usage: { input: 8, output: 4 } }
      },
      ({ update }) => {
        update({ content: '<think>Inline thought</think>Found both.', reasoning: 'Private final' })
        return { calls: [], usage }
      },
    ],
  })

  const running = agent.start()
  try {
    await started[0].promise
    assert.equal(invocation.length, 1)
    assert.equal(requests.length, 1)
    assert.deepEqual(records.at(-1).exchanges, [])
    results[0].resolve(textResult('first result'))
    await started[1].promise
    assert.equal(requests.length, 1)
    assert.deepEqual(records.at(-1).exchanges, [])
    results[1].resolve(textResult('second result'))
    await running
  } finally {
    agent.cancel()
    await running
  }

  assert.deepEqual(invocation.map(({ name, args }) => [name, args]), [
    ['lookup/item', { item: 2 }], ['lookup/item', { item: 1 }],
  ])
  for (const [index, { checkpoint, signal, timeout }] of invocation.entries()) {
    assert.equal(checkpoint.run.state, 'executing_tools')
    assert.equal(checkpoint.run.executed, index + 1)
    assert.equal(checkpoint.run.steps[0].traces[index].status, 'running')
    assert.equal(timeout, defaults.toolSeconds * 1000)
    assert.ok(signal instanceof AbortSignal)
  }
  const system = { role: 'system', content: `${modeInstructions.Agent} ${instructions}\n\nBe concise.` }
  const definitions = registry.available().map(entry => registry.definition(entry))
  assert.deepEqual(requests[0], { messages: [system, ...history], tools: definitions })
  assert.deepEqual(definitions[1], {
    type: 'function', function: { name: tool.name, description: 'Mock server: Look up an item', parameters: spec.inputSchema },
  })
  const traces = agent.run.steps[0].traces
  assert.deepEqual(traces.map(({ id, status }) => [id, status]), [['first', 'completed'], ['second', 'completed']])
  const exchanges = [
    { role: 'assistant', content: 'I will look.', tool_calls: calls },
    { role: 'tool', tool_call_id: 'first', content: traces[0].result },
    { role: 'tool', tool_call_id: 'second', content: traces[1].result },
  ]
  assert.deepEqual(requests[1], { messages: [system, ...history, ...exchanges], tools: definitions })
  assert.equal(agent.run.steps[0].reasoning, 'Private step')
  assert.equal(agent.run.state, 'completed')
  assert.equal(agent.run.model, 'actual')
  assert.deepEqual(agent.run.usage, usage)
  assert.equal(agent.run.iterations, 2)
  assert.equal(records.at(-1).answer, 'Found both.')
  assert.deepEqual(records.at(-1).exchanges, exchanges)
  assert.equal(events.at(-1).separate, 'Private final')
})

test('tool-off runs keep mode instructions, omit tool guidance and reject native requests without dispatch', async () => {
  const registry = new Registry()
  let invocations = 0
  const tool = mockTool(registry, async () => { invocations++; return textResult('unexpected') }, 'allow')
  const { agent, requests } = scenario({ registry, useTools: false, infer: [reply(call('unexpected', tool, { item: 1 }))] })
  await agent.start()
  assert.deepEqual(requests, [{ messages: [{ role: 'system', content: modeInstructions.Agent+'\n\nBe concise.' }, ...history], tools: [] }])
  assert.equal(agent.run.inspector.runtime, modeInstructions.Agent)
  assert.equal(agent.run.state, 'failed')
  assert.match(agent.run.error, /tools disabled/)
  assert.equal(invocations, 0)

  const plain = scenario({ prompt: '' })
  await plain.agent.start()
  assert.deepEqual(plain.requests, [{ messages: [{role:'system',content:modeInstructions.Agent},...history], tools: [] }])
  assert.equal(plain.agent.run.state, 'completed')
})

test('Chat and Plan filter before All, Dynamic and discovery; forged calls never dispatch',async t=>{
  const registry=new Registry()
  let executed=0
  const invoke=async()=>{executed++;return textResult('unexpected')}
  const add=(group,names)=>registry.attach('native:'+group,group,names.map(name=>({name,inputSchema:{type:'object'}})),invoke,'builtin')
    .map(t=>registry.set(t,true,'allow'))
  const [,write,unknown]=add('filesystem',['read_file','write_file','future_operation'])
  const [command]=add('execution',['exec_command','exec_status','exec_output','exec_cancel'])
  add('search',['web_search'])
  add('fetch',['web_fetch'])
  const unmarked=mockTool(registry,invoke,'allow')
  for(const agentMode of ['Chat','Plan']) {
    const denied=[write,unknown,unmarked,...(agentMode==='Chat'?[command]:[])]
    const {agent,requests}=scenario({registry,agentMode,infer:[reply(...denied.map((t,i)=>call('id'+i,t,{})))]})
    await agent.start()
    const expected=['read_file','web_search','web_fetch',...(agentMode==='Plan'?['exec_command','exec_status','exec_output','exec_cancel']:[])].sort()
    assert.deepEqual(requests[0].tools.map(t=>t.function.name),expected)
    assert.ok(agent.run.steps[0].traces.every(t=>t.status==='denied'))
    assert.equal(agent.run.agentMode,agentMode)
    assert.deepEqual(agent.run.context.selected,expected)
    const plain=scenario({agentMode,useTools:false})
    await plain.agent.start()
    assert.ok(plain.requests[0].messages[0].content.startsWith(modeInstructions[agentMode]))
    const ctx=new Context({...agent.options,context:{settings:{mode:'dynamic'},files:tempFiles(t),dest:{},model:{id:'sample'}}})
    const selection=ctx.selection.select([{role:'user',content:'inspect the file'}])
    const discover=selection.tools.find(t=>t.name==='discover_tools')
    const result=await discover.invoke('',{activate:denied.map(t=>t.name)})
    assert.deepEqual(result.structuredContent.activated,[])
    assert.deepEqual(result.structuredContent.matches.map(t=>t.name),expected)
    const paired=scenario({registry,agentMode,authorize:async()=>{}})
    await paired.agent.start()
    assert.deepEqual(paired.agent.run.context.selected,['read_file','web_fetch','web_search'])
  }
  assert.equal(executed,0)
  assert.throws(()=>scenario({agentMode:'invalid'}),/Unknown conversation mode/)
})

test('MCP read-only is an explicit definition-bound grant, independent of permissions and annotations',async()=>{
  const grants={}
  const registry=new Registry(grants)
  const attach=description=>registry.attach('sample','Fixture',[{...spec,description,annotations:{readOnlyHint:true}}],async()=>textResult('ok'))[0]
  const offered=async agentMode=>{
    const {agent}=scenario({registry,agentMode})
    await agent.start()
    return agent.run.context.selected
  }
  const tool=attach('Original')
  assert.deepEqual(await offered('Chat'),[])
  assert.deepEqual(await offered('Agent'),[tool.name])
  registry.set(tool,true,'ask',true)
  const restored=attach('Original')
  assert.equal(restored.permission,'ask')
  for(const mode of ['Chat','Plan']) assert.deepEqual(await offered(mode),[tool.name])
  registry.set(restored,true,'deny')
  assert.deepEqual(await offered('Plan'),[])
  const changed=attach('Changed')
  assert.ok(!changed.readOnly)
  assert.deepEqual(await offered('Chat'),[])
})

test('approval is single-use: deny returns an observation, once does not persist, always applies within the batch', async () => {
  const grants = {}
  const writes = []
  const registry = new Registry(grants, () => writes.push(structuredClone(grants)))
  const invocations = []
  const tool = mockTool(registry, async (_, args) => { invocations.push(args.item); return textResult('ok') })
  const decisions = ['deny', 'once', 'always']
  const nonces = []
  const rejected = []
  const { agent, records, requests } = scenario({
    registry,
    infer: [reply(...[1, 2, 3, 4].map(item => call(String(item), tool, { item })))],
    emit: ({ run }) => {
      if (run.state !== 'awaiting_approval') return
      const nonce = run.steps.at(-1).traces.at(-1).approval
      nonces.push(nonce)
      for (const [key, decision] of [[`${nonce}-wrong`, 'once'], [nonce, 'invalid']]) {
        try { agent.decide(key, decision) } catch (error) { rejected.push(error) }
      }
      agent.decide(nonce, decisions.shift())
      try { agent.decide(nonce, 'once') } catch (error) { rejected.push(error) }
    },
  })
  await agent.start()
  assert.equal(agent.run.state, 'completed')
  assert.equal(new Set(nonces).size, 3)
  assert.ok(nonces.every(nonce => typeof nonce === 'string' && nonce.length > 0))
  assert.equal(rejected.length, 9)
  assert.ok(rejected.every(error => error instanceof PublicError && /expired or already used/.test(error.message)))
  assert.deepEqual(invocations, [2, 3, 4])
  assert.deepEqual(writes.map(write => write[tool.id].permission), ['ask', 'allow'])
  assert.equal(registry.available()[0].permission, 'allow')
  assert.deepEqual(agent.run.steps[0].traces.map(t => t.status), ['denied', 'completed', 'completed', 'completed'])
  assert.match(requests[1].messages.find(m => m.tool_call_id === '1').content, /User denied/)
  assert.ok(records.at(-1).run.steps[0].traces.every(t => !('approval' in t)))
})

test('unoffered names, invalid arguments and explicit tool errors become ordered observations', async () => {
  const registry = new Registry()
  const invoked = []
  const tool = mockTool(registry, async (_, args) => {
    invoked.push(args.item)
    return args.item === 1 ? { ...textResult('not found'), isError: true } : textResult('found')
  }, 'allow')
  const [disabled, denied] = registry.attach('unavailable', 'Unavailable', [
    { ...spec, name: 'disabled' }, { ...spec, name: 'denied' },
  ], async () => { invoked.push('unavailable'); return textResult('unexpected') })
  registry.set(disabled, false, 'allow')
  registry.set(denied, true, 'deny')
  const calls = [
    call('unknown', { name: 'unknown' }, { item: 1 }), call('disabled', disabled, {}),
    call('denied', denied, {}), call('wrong-type', tool, { item: '1' }), call('non-object', tool, []),
    call('error', tool, { item: 1 }), call('success', tool, { item: 2 }),
  ]
  const { agent, requests } = scenario({ registry, infer: [reply(...calls)] })
  await agent.start()
  assert.equal(agent.run.state, 'completed')
  assert.deepEqual(invoked, [1, 2])
  assert.deepEqual(requests[0].tools.map(t => t.function.name), [tool.name])
  const traces = agent.run.steps[0].traces
  assert.deepEqual(traces.map(t => t.status), ['denied', 'denied', 'denied', 'failed', 'failed', 'failed', 'completed'])
  const observations = requests[1].messages.filter(m => m.role === 'tool')
  assert.deepEqual(observations.map(m => m.tool_call_id), calls.map(c => c.id))
  assert.deepEqual(observations.map(m => m.content), traces.map(t => t.result))
  assert.match(observations[3].content, /Invalid tool arguments/)
  assert.deepEqual(JSON.parse(observations[5].content), { ...textResult('not found'), isError: true })
  assert.equal(agent.run.executed, 2)
})

test('tool results and the inspector are bounded, while published secrets are redacted', async () => {
  const registry = new Registry()
  const secret = 'fixture-secret-value'
  const sideEffect = []
  const tool = mockTool(registry, async (_, args) => {
    sideEffect.push(args)
    return {
      content: [{ type: 'text', text: secret }, { type: 'image', data: 'omit-this-data', mimeType: 'image/png' }],
      structuredContent: { token: 'opaque', long: '🧮'.repeat(1024) },
    }
  }, 'allow')
  const { agent, records, requests, events } = scenario({
    registry, secrets: [secret], limits: { resultBytes: 1024 },
    prompt: `Do not share ${secret}.`,
    represent: () => ({ secret, body: 'a'.repeat(300_000) }),
    infer: [
      ({ update }) => {
        update({ content: secret, reasoning: `Bearer ${secret}` })
        return reply(call('redaction', tool, { item: 1, marker: 'schema-private-value' }))
      },
      ({ update }) => {
        update({ content: `Final: ${secret}`, reasoning: '' })
        return reply()
      },
    ],
  })
  await agent.start()
  assert.equal(agent.run.state, 'completed')
  assert.deepEqual(sideEffect, [{ item: 1, marker: 'schema-private-value' }])
  const [trace] = agent.run.steps[0].traces
  assert.deepEqual(trace.arguments, { item: 1, marker: '[redacted]' })
  assert.deepEqual(trace.types, ['structuredContent', 'text', 'image'])
  assert.equal(trace.truncated, true)
  assert.ok(Buffer.byteLength(trace.result) <= 1024)
  const result = JSON.parse(trace.result)
  assert.equal(result.truncated, true)
  assert.match(result.preview, /"type":"image","omitted":true/)
  assert.equal(agent.run.inspector.request.truncated, true)
  assert.equal(agent.run.inspector.prompt, 'Do not share [redacted].')
  const published = JSON.stringify({ records, events })
  for (const omitted of [secret, 'schema-private-value', 'omit-this-data', 'opaque']) {
    assert.ok(!published.includes(omitted), omitted)
  }
  assert.equal(records.at(-1).answer, 'Final: [redacted]')
  assert.deepEqual(JSON.parse(requests[1].messages.at(-2).tool_calls[0].function.arguments), trace.arguments)
  assert.equal(requests[1].messages.at(-1).content, trace.result)
})

test('canonical repeats are consecutive and call limits count rejected requests', async t => {
  for (const limit of ['repeats', 'calls', 'iterations']) {
    await t.test(limit, async () => {
      const registry = new Registry()
      const invoked = []
      const tool = mockTool(registry, async (_, args) => { invoked.push(args.item); return textResult('ok') }, 'allow')
      const makeCall = (id, item, reverse = false) => call(id, tool,
        reverse ? { marker: 'x', item } : { item, marker: 'x' })
      const batches = {
        repeats: [
          reply(makeCall('a', 1), makeCall('b', 2), makeCall('c', 1)),
          reply(makeCall('d', 1, true), makeCall('e', 9)),
        ],
        calls: [
          reply(call('invalid', tool, {})),
          reply(makeCall('a', 1), makeCall('b', 2), makeCall('c', 3)),
        ],
        iterations: [reply(makeCall('a', 1)), reply(makeCall('b', 2))],
      }
      const limits = { repeats: 1, calls: 2, iterations: 1 }
      const scenarios = {
        repeats: { invoked: [1, 2, 1], error: /identical tool call/, ids: ['d', 'e'] },
        calls: { invoked: [1], error: /Total tool call/, ids: ['a', 'b', 'c'] },
        iterations: { invoked: [1], error: /Model iteration/, ids: ['a'] },
      }
      const expected = scenarios[limit]
      const { agent, records, requests } = scenario({ registry, limits: { [limit]: limits[limit] }, infer: batches[limit] })
      await agent.start()
      assert.equal(agent.run.state, 'limit_reached')
      assert.match(agent.run.error, expected.error)
      assert.deepEqual(invoked, expected.invoked)
      assert.equal(requests.length, limit === 'iterations' ? 1 : 2)
      const exchanges = records.at(-1).exchanges
      assert.deepEqual(exchanges.slice(-expected.ids.length).map(m => m.tool_call_id), expected.ids)
      if (limit !== 'iterations') {
        assert.match(exchanges.at(-2).content, /Not executed/)
        assert.match(exchanges.at(-1).content, /Not executed/)
      }
    })
  }
})

test('the run byte cap counts UTF-8 across iterations and rejects the oversized delta', async () => {
  const registry = new Registry()
  const tool = mockTool(registry, async () => textResult('ok'), 'allow')
  const { agent, records, events } = scenario({
    registry,
    infer: [
      ({ update }) => {
        update({ content: '🧮'.repeat(150_000), reasoning: '' })
        return reply(call('first', tool, { item: 1 }))
      },
      ({ update }) => {
        update({ content: 'Retained prefix.', reasoning: '' })
        update({ content: '', reasoning: '🧮'.repeat(105_000) })
        update({ content: 'late delta', reasoning: '' })
        return reply(call('late', tool, { item: 2 }))
      },
    ],
  })
  await agent.start()
  assert.equal(agent.run.state, 'limit_reached')
  assert.match(agent.run.error, /output size limit/)
  assert.equal(agent.run.executed, 1)
  assert.equal(records.at(-1).answer, 'Retained prefix.')
  assert.equal(events.at(-1).separate, '')
})

test('approval pauses the active timer, and the timer resumes after a decision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const registry = new Registry()
  const paused = Promise.withResolvers()
  const secondInference = Promise.withResolvers()
  const completion = Promise.withResolvers()
  const tool = mockTool(registry, async () => textResult('ok'))
  const { agent, records } = scenario({
    registry, limits: { activeSeconds: 1 },
    infer: [reply(call('ask', tool, { item: 1 })), ({ signal }) => {
      secondInference.resolve(signal)
      return completion.promise
    }],
    emit: ({ run }) => {
      if (run.state === 'awaiting_approval') paused.resolve(run.steps[0].traces[0].approval)
    },
  })
  const running = agent.start()
  try {
    const nonce = await paused.promise
    t.mock.timers.tick(599_999)
    assert.equal(agent.run.state, 'awaiting_approval')
    assert.equal(agent.signal.aborted, false)
    agent.decide(nonce, 'once')
    const signal = await secondInference.promise
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(1000)
    await running
    assert.equal(signal.aborted, true)
    assert.equal(agent.run.state, 'limit_reached')
    assert.match(agent.run.error, /Active execution time limit/)
    assert.equal(records.at(-1).run.steps[0].traces[0].status, 'completed')
  } finally {
    agent.cancel()
    completion.resolve(reply())
    await running
  }
})

test('stopping or expiring an approval leaves the invocation unlaunched and invalidates its nonce', async t => {
  for (const outcome of ['stop', 'expiry']) {
    await t.test(outcome, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const registry = new Registry()
      const paused = Promise.withResolvers()
      let invoked = 0
      const tool = mockTool(registry, async () => { invoked++; return textResult('unexpected') })
      const { agent, records, requests } = scenario({
        registry, infer: [reply(call('ask', tool, { item: 1 }), call('next', tool, { item: 2 }))],
        emit: ({ run }) => {
          if (run.state === 'awaiting_approval') paused.resolve(run.steps[0].traces[0].approval)
        },
      })
      const running = agent.start()
      try {
        const nonce = await paused.promise
        if (outcome === 'expiry') t.mock.timers.tick(600_000)
        else agent.cancel()
        await running
        assert.equal(agent.run.state, 'cancelled')
        assert.match(agent.run.error, outcome === 'expiry' ? /Approval expired/ : /Run stopped/)
        assert.doesNotMatch(agent.run.error, /unknown/)
        assert.throws(() => agent.decide(nonce, 'always'), PublicError)
      } finally {
        agent.cancel()
        await running
      }
      assert.equal(invoked, 0)
      assert.equal(requests.length, 1)
      const [{ status, approval }] = agent.run.steps[0].traces
      assert.equal(status, 'cancelled')
      assert.equal(approval, undefined)
      assert.deepEqual(records.at(-1).exchanges.slice(1).map(m => m.tool_call_id), ['ask', 'next'])
      assert.ok(records.at(-1).exchanges.slice(1).every(m => /Not executed/.test(m.content)))
    })
  }
})

test('stopping inference keeps its partial answer and ignores late callbacks', async () => {
  const completion = Promise.withResolvers()
  let lateUpdate
  const { agent, events, records } = scenario({
    infer: [({ update }) => {
      lateUpdate = update
      update({ content: 'Partial answer.', reasoning: '' })
      return completion.promise
    }],
  })
  const running = agent.start()
  agent.cancel()
  await running
  const count = events.length
  lateUpdate({ content: ' Late text.', reasoning: ' Late reasoning.' })
  completion.resolve(reply())
  assert.equal(agent.run.state, 'cancelled')
  assert.equal(records.at(-1).answer, 'Partial answer.')
  assert.equal(events.length, count)
  assert.deepEqual(agent.run.steps, [])
})

test('interrupted dispatch never retries or advances the batch', async t => {
  for (const outcome of ['stop', 'tool timeout', 'active timeout', 'rejection']) {
    await t.test(outcome, async t => {
      if (outcome === 'active timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
      const registry = new Registry()
      const started = Promise.withResolvers()
      const response = Promise.withResolvers()
      let invoked = 0
      const tool = mockTool(registry, async (_, _args, signal) => {
        invoked++
        started.resolve(signal)
        return response.promise
      }, 'allow')
      const { agent, records, requests } = scenario({
        registry,
        limits: { toolSeconds: outcome === 'tool timeout' ? 0.02 : defaults.toolSeconds, activeSeconds: 1 },
        infer: [reply(call('running', tool, { item: 1 }), call('pending', tool, { item: 2 }))],
      })
      const running = agent.start()
      try {
        const signal = await started.promise
        if (outcome === 'stop') agent.cancel()
        if (outcome === 'active timeout') t.mock.timers.tick(1000)
        if (outcome === 'rejection') response.reject(new Error('private transport error'))
        await running
        assert.equal(signal.aborted, outcome !== 'rejection')
        const expected = {
          stop: ['cancelled', 'cancelled'],
          'tool timeout': ['failed', 'timed_out'],
          'active timeout': ['limit_reached', 'cancelled'],
          rejection: ['failed', 'failed'],
        }
        const [state, status] = expected[outcome]
        assert.equal(agent.run.state, state)
        assert.deepEqual(agent.run.steps[0].traces.map(t => t.status), [status])
        assert.match(agent.run.error, /unknown/i)
        if (outcome === 'active timeout') assert.match(agent.run.error, /Active execution time limit/)
        assert.doesNotMatch(agent.run.error, /private transport error/)
      } finally {
        agent.cancel()
        response.resolve(textResult('too late'))
        await running
      }
      assert.equal(invoked, 1)
      assert.equal(requests.length, 1)
      const observations = records.at(-1).exchanges.slice(1)
      assert.deepEqual(observations.map(m => m.tool_call_id), ['running', 'pending'])
      assert.match(observations[0].content, /unknown/)
      assert.match(observations[1].content, /Not executed/)
    })
  }
})

test('a live replacement during inference cannot receive a request for the previously offered definition', async () => {
  const registry = new Registry()
  const invoked = []
  const original = mockTool(registry, async () => { invoked.push('original'); return textResult('old') }, 'allow')
  const { agent, requests } = scenario({
    registry,
    infer: [
      () => {
        mockTool(registry, async () => { invoked.push('replacement'); return textResult('new') })
        return reply(call('stale', original, { item: 1 }))
      },
      reply(),
    ],
  })
  await agent.start()
  assert.equal(agent.run.state, 'completed')
  assert.deepEqual(invoked, [])
  assert.equal(agent.run.steps[0].traces[0].status, 'denied')
  assert.match(requests[1].messages.at(-1).content, /changed tool/)
  assert.equal(registry.available()[0].permission, 'allow')
})

test('a changed definition while awaiting approval cannot be granted or executed with a stale nonce', async () => {
  const registry = new Registry()
  const invoked = []
  const tool = mockTool(registry, async () => { invoked.push('original'); return textResult('old') })
  const paused = Promise.withResolvers()
  const { agent, requests } = scenario({
    registry, infer: [reply(call('stale', tool, { item: 1 }))],
    emit: ({ run }) => {
      if (run.state === 'awaiting_approval') paused.resolve(run.steps[0].traces[0].approval)
    },
  })
  const running = agent.start()
  try {
    const nonce = await paused.promise
    const [replacement] = registry.attach('mock-server', 'Mock server', [
      { ...spec, description: 'Changed description' },
    ], async () => { invoked.push('replacement'); return textResult('new') })
    agent.decide(nonce, 'always')
    await running
    assert.equal(replacement.permission, 'ask')
    assert.equal(registry.grants[tool.id].permission, 'ask')
    assert.throws(() => agent.decide(nonce, 'once'), PublicError)
  } finally {
    agent.cancel()
    await running
  }
  assert.equal(agent.run.state, 'completed')
  assert.deepEqual(invoked, [])
  assert.equal(agent.run.steps[0].traces[0].status, 'denied')
  assert.match(requests[1].messages.at(-1).content, /changed while awaiting approval/)
  assert.match(requests[1].tools[0].function.description, /Changed description/)
})

test('revoking permission during a batch leaves the running call intact and denies the next one', async () => {
  const registry = new Registry()
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  const invoked = []
  const [other] = registry.attach('other', 'Other', [spec], async () => textResult('unused'))
  const tool = mockTool(registry, async (_, args) => {
    invoked.push(args.item)
    started.resolve()
    return response.promise
  }, 'allow')
  const { agent, requests } = scenario({
    registry,
    infer: [reply(call('running', tool, { item: 1 }), call('next', tool, { item: 2 }))],
  })
  const running = agent.start()
  try {
    await started.promise
    registry.set(tool, true, 'deny')
    response.resolve(textResult('finished'))
    await running
  } finally {
    agent.cancel()
    await running
  }
  assert.equal(agent.run.state, 'completed')
  assert.deepEqual(invoked, [1])
  assert.deepEqual(agent.run.steps[0].traces.map(t => t.status), ['completed', 'denied'])
  assert.deepEqual(requests[1].tools.map(t => t.function.name), [other.name])
  assert.match(requests[1].messages.at(-1).content, /changed tool/)
})

test('registry validates schemas, namespaces names and rechecks permission at dispatch', async () => {
  const registry = new Registry()
  const invoked = []
  const invoke = async (...args) => { invoked.push(args); return textResult('ok') }
  const [tool, invalid] = registry.attach('a', 'A', [
    spec, { name: 'invalid', inputSchema: { type: 'object', properties: { item: { type: 'invalid' } } } },
  ], invoke)
  const [other] = registry.attach('b', 'B', [spec], invoke, 'builtin')
  assert.notEqual(tool.name, other.name)
  assert.match(tool.name, /^mcp_[A-Za-z0-9_-]+$/)
  assert.match(other.name, /^builtin_[A-Za-z0-9_-]+$/)
  assert.equal(invalid.enabled, false)
  assert.match(invalid.error, /Invalid or unsupported JSON Schema/)
  assert.throws(() => registry.set(invalid, true, 'allow'), PublicError)
  assert.deepEqual(registry.available().map(t => t.name), [other.name, tool.name])
  const signal = new AbortController().signal
  const dispatch = (entry, args = { item: 1 }, approved = true, passedSignal = signal) =>
    registry.dispatch(entry, args, approved, passedSignal, 321)
  assert.throws(() => dispatch(tool, { item: 1 }, false), PublicError)
  assert.throws(() => dispatch(tool, { item: 1, extra: true }), PublicError)
  assert.throws(() => dispatch(tool, { item: '1' }), PublicError)
  assert.throws(() => dispatch(tool, { item: 1 }, true, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(invoked, [])
  await dispatch(tool)
  const allowed = registry.set(tool, true, 'allow')
  assert.throws(() => dispatch(tool), PublicError)
  await dispatch(allowed, { item: 2 }, false)
  const denied = registry.set(allowed, true, 'deny')
  assert.throws(() => dispatch(denied), PublicError)
  const disabled = registry.set(denied, false, 'allow')
  assert.throws(() => dispatch(disabled), PublicError)
  registry.detach('b')
  assert.throws(() => dispatch(other), PublicError)
  assert.deepEqual(registry.available(), [])
  assert.deepEqual(invoked, [[spec.name, { item: 1 }, signal, 321], [spec.name, { item: 2 }, signal, 321]])
})

test('registry persists grants only for unchanged definitions and drops removed grants', t => {
  const files = tempFiles(t)
  const grants = {}
  const createRegistry = state => new Registry(state, () => files.save('grants', state))
  const registry = createRegistry(grants)
  const invoke = async () => textResult('ok')
  const [tool, removed] = registry.attach('server', 'Mock server', [spec, { ...spec, name: 'removed' }], invoke)
  const allowed = registry.set(tool, false, 'allow')
  const restored = createRegistry(files.read('grants', {}))
  const reordered = { inputSchema: spec.inputSchema, description: spec.description, name: spec.name }
  const [unchanged] = restored.attach('server', 'Mock server', [reordered], invoke)
  assert.deepEqual([unchanged.id, unchanged.name, unchanged.version], [tool.id, tool.name, tool.version])
  assert.equal(unchanged.permission, allowed.permission)
  assert.equal(unchanged.enabled, allowed.enabled)
  assert.equal(files.read('grants', {})[removed.id], undefined)
  const [changed] = restored.attach('server', 'Mock server', [
    { ...spec, inputSchema: { ...spec.inputSchema, required: [] } },
  ], invoke)
  assert.equal(changed.id, unchanged.id)
  assert.equal(changed.name, unchanged.name)
  assert.notEqual(changed.version, unchanged.version)
  assert.equal(changed.permission, 'ask')
  assert.equal(changed.enabled, true)
  assert.deepEqual(files.read('grants', {})[tool.id], { version: changed.version, permission: 'ask', enabled: true })
  assert.throws(() => restored.set(unchanged, true, 'allow'), PublicError)
})

test('journal startup interrupts every active phase and leaves terminal records and finished traces intact', t => {
  const files = tempFiles(t)
  const trace = (id, status, result) => ({ id, name: 'lookup', server: 'Mock', status, arguments: {}, result })
  const record = (state, traces = []) => ({
    run: { id: state, state, provider: 'mock', model: 'mock', iterations: 1, executed: 0,
      steps: [{ content: '', reasoning: '', traces }] },
    answer: 'partial', exchanges: [],
  })
  const finished = trace('completed-trace', 'completed', 'preserved')
  const saved = [
    record('generating'),
    record('awaiting_approval', [finished, { ...trace('waiting', 'awaiting_approval'), approval: 'stale' }]),
    record('executing_tools', [finished, trace('in-flight', 'running')]),
    record('completed', [finished]), record('failed'), record('cancelled'), record('limit_reached'),
  ]
  files.save('runs', saved)
  assert.deepEqual(saved.map(({ run }) => active(run)), [true, true, true, false, false, false, false])
  const reopened = new Journal(files)
  for (const { run } of saved.slice(0, 3)) {
    const current = reopened.find(run.id)
    assert.equal(current.run.state, 'interrupted')
    assert.equal(active(current.run), false)
    assert.match(current.run.error, /unknown.*Nothing was retried/)
    assert.equal(current.answer, 'partial')
    if (run.steps[0].traces.length) {
      const [untouched, cancelled] = current.run.steps[0].traces
      assert.deepEqual(untouched, finished)
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(cancelled.result, current.run.error)
      assert.ok(!('approval' in cancelled))
    }
  }
  assert.deepEqual(reopened.records.slice(3), saved.slice(3))
  assert.deepEqual(files.read('runs', []), reopened.records)
  assert.deepEqual(new Journal(files).records, reopened.records)
})

test('the pre-dispatch journal checkpoint survives restart without repeating the mock invocation', async t => {
  const files = tempFiles(t)
  const journal = new Journal(files)
  const registry = new Registry()
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  let invoked = 0
  const tool = mockTool(registry, async () => {
    invoked++
    started.resolve(files.read('runs', [])[0])
    return result.promise
  }, 'allow')
  const { agent } = scenario({
    registry, infer: [reply(call('live', tool, { item: 1 }), call('unlaunched', tool, { item: 2 }))],
    checkpoint: record => journal.put(record),
  })
  const running = agent.start()
  try {
    const checkpoint = await started.promise
    assert.equal(checkpoint.run.state, 'executing_tools')
    assert.equal(checkpoint.run.steps[0].traces[0].status, 'running')
    const reopened = new Journal(files).find(agent.run.id)
    assert.equal(reopened.run.state, 'interrupted')
    assert.deepEqual(reopened.run.steps[0].traces.map(trace => [trace.id, trace.status]), [['live', 'cancelled']])
    assert.deepEqual(reopened.exchanges.map(m => m.role), ['assistant','tool','tool'])
    assert.match(reopened.exchanges[1].content, /unknown/)
    assert.match(reopened.exchanges[2].content, /Not executed/)
    assert.equal(invoked, 1)
  } finally {
    agent.cancel()
    result.resolve(textResult('too late'))
    await running
  }
})

test('journal replaces checkpoints, enforces record and byte retention, and saves privately', t => {
  const files = tempFiles(t)
  const journal = new Journal(files)
  const record = (id, answer) => ({
    run: { id, state: 'completed', provider: 'mock', model: 'mock', iterations: 1, executed: 0, steps: [] },
    exchanges: [], answer,
  })
  for (let index = 0; index < 41; index++) journal.put(record(String(index), 'small'))
  journal.put(record('2', 'updated'))
  const reopened = new Journal(files)
  assert.equal(reopened.records.length, 40)
  assert.deepEqual(reopened.records.slice(0, 2).map(({ run }) => run.id), ['2', '40'])
  assert.equal(reopened.find('2').answer, 'updated')
  assert.equal(reopened.find('0'), undefined)

  const largeAnswer = '🧮'.repeat(1_025_000)
  reopened.put(record('large-1', largeAnswer))
  reopened.put(record('large-2', largeAnswer))
  assert.deepEqual(new Journal(files).records.map(({ run }) => run.id), ['large-2'])
  assert.equal(statSync(files.directory).mode & 0o777, 0o700)
  assert.equal(statSync(join(files.directory, 'runs.json')).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(files.directory), ['runs.json'])
  assert.throws(() => new Files(process.cwd()), /outside the served directory/)
})
