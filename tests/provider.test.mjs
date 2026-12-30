import test from 'node:test'
import assert from 'node:assert/strict'
import { consume, normalizeUrl, payload, describe, openAI } from '../src/provider.ts'
import { splitThinking } from '../src/reasoning.ts'
import { context } from '../src/domain.ts'

test('video wire format stays out of summaries and inspector attempts',async()=>{
  const sent=[],attempts=[]
  const req={url:'https://example.org/v1',key:'',model:{id:'example',video:true},
    messages:[{role:'user',content:'Watch',media:[{hash:'fixture',size:3,type:'video/mp4'}]}],
    generation:{stream:false},signal:AbortSignal.timeout(5000),resolveMedia:async()=> 'YWJj',
    onAttempt:b=>attempts.push(b),fetcher:async(_,init)=>{
      sent.push(JSON.parse(init.body))
      return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'ok'}}]})
    }}
  await openAI.complete(req,()=>{})
  assert.deepEqual(sent[0].messages[0].content[0],{type:'input_video',input_video:{data:'YWJj'}})
  await openAI.complete({...req,summary:true,resolveMedia:()=>assert.fail()},()=>{})
  assert.deepEqual(sent[1].messages,[{role:'user',content:'Watch\n[Video]'}])
  assert.ok(!JSON.stringify(attempts).includes('YWJj'))
  await assert.rejects(openAI.complete({...req,model:{id:'plain'}},()=>{}),/disabled/)
  assert.equal(sent.length,2)
})

test('base URL normalization preserves provider prefixes', () => {
  for (const suffix of ['', '/', '/v1/', '/v1/v1/models', '/v1/chat/completions/']) {
    assert.equal(normalizeUrl('http://localhost:8000' + suffix), 'http://localhost:8000/v1')
  }
  assert.equal(normalizeUrl('https://example.org/api/v1/models'), 'https://example.org/api/v1')
  assert.throws(() => normalizeUrl('https://example.org/?key=hidden'))
})

test('explicit generation parameters and supported model fields only', () => {
  const body = payload({ id: 'x', supported: ['temperature','max_completion_tokens'] }, [],
    { stream: true, temperature: 0, top_p: 0.9, max_tokens: 5 })
  assert.deepEqual(body, { model: 'x', stream: true, messages: [], temperature: 0, max_completion_tokens: 5 })
})

test('only final content and enabled prompt go in history', () => {
  const messages = [{ role: 'assistant', content: 'answer', reasoning: 'private', raw: 'raw' }]
  assert.deepEqual(context(messages, { enabled: false, text: 'system' }), [{ role: 'assistant', content: 'answer' }])
  assert.equal(context(messages, { enabled: true, text: 'system' })[0].role, 'system')
})

test('tag boundaries and literal examples', () => {
  assert.deepEqual(splitThinking('<think>work</th'), { reasoning: 'work', content: '', thinking: true })
  assert.deepEqual(splitThinking('<think>work</think>hello'), { reasoning: 'work', content: 'hello', thinking: false })
  assert.equal(splitThinking('`<think>`').content, '`<think>`')
})

function stream(text) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}
const event = delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\r\n\r\n`
test('fragmented UTF-8, CRLF, comments, both reasoning fields and DONE', async () => {
  const out = []
  await consume(stream(': keepalive\r\n\r\n' + event({ reasoning_content: 'α' }) + event({ reasoning: '🧮' })
    + event({ content: 'résultat' }) + 'data: [DONE]\n\n'), d => out.push(d.reasoning || d.content), true)
  assert.deepEqual(out, ['α', '🧮', 'résultat'])
})
test('errors are redacted and premature EOF never looks complete', async () => {
  await assert.rejects(consume(stream(event({ content: 'partial' })), () => {}, true), /unexpectedly/)
  for (const data of ['{"error":"secret"}', 'secret']) {
    await assert.rejects(consume(stream(`data: ${data}\n\n`), () => {}, true), error => !describe(error).includes('secret'))
  }
})
test('ordinary JSON when streaming is disabled', async () => {
  const out = []
  await consume(new Response(JSON.stringify({ choices: [{ message: { content: 'yes' } }] })), d => out.push(d.content), false)
  assert.deepEqual(out, ['yes'])
})
