import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Agent} from '../server/agent.ts'
import {Files} from '../server/persistence.ts'
import {Registry} from '../server/registry.ts'
import {Selection} from '../server/selection.ts'
import {observations,totals} from '../server/context.ts'
import {budget,preferences,Meter,estimate} from '../server/measurement.ts'
import {defaults} from '../src/agentTypes.ts'
import {readUsage,openAI,describe,ContextOverflow} from '../src/provider.ts'

const user=content=>({role:'user',content})
const assistant=content=>({role:'assistant',content})
const json=(value,status=200)=>Response.json(value,{status})
const reply=(content='Hello',usage={prompt_tokens:440,completion_tokens:20})=>
  json({choices:[{message:assistant(content),finish_reason:'stop'}],usage})
const overflow=()=>json({error:{code:'context_length_exceeded'}},400)
const request={url:'http://127.0.0.1:8000/v1',signal:AbortSignal.timeout(30000),key:'',model:{id:'fixture'},
  messages:[user('Hello')],generation:{stream:true},includeUsage:true}
const summary=['Objective','Requirements','Completed Work','Current State','Relevant Files and Resources','Errors and Blockers','Decisions','Pending Work','Next Action']
  .map(name=>`## ${name}\n${name==='Objective'?'Fix sample.py':'None'}`).join('\n')
const history=[user('Fix sample.py'),assistant('Earlier synthetic observations. '.repeat(115)),user('Continue precisely')]
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'flo-context-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const events=[],requests=[],registry=new Registry()
  const create=(respond,options={})=>{
    const dest={url:request.url,key:'',fetcher:async(_,init)=>{
      const body=JSON.parse(init.body)
      requests.push(body)
      return respond(body)
    }}
    const config={files:new Files(dir),scope:'scope',thread:'thread',model:request.model,settings:preferences({recent:0}),
      generation:{stream:false},manual:false,dest,revisions:[],...options.config}
    return new Agent({id:crypto.randomUUID(),registry,useTools:true,secrets:['synthetic-private'],limits:defaults,
      history:structuredClone(history),prompt:'Trusted prompt',provider:'Fixture',model:'fixture',
      emit:e=>events.push(structuredClone(e)),describe,checkpoint(){},...options,context:config})
  }
  return {dir,events,requests,registry,create}
}
test('usage preserves missing fields, inclusive cache and reasoning counts and numeric-only diagnostics',()=>{
  assert.deepEqual(readUsage(null),{})
  const u=readUsage({prompt_tokens:80,completion_tokens:14,total_tokens:94,cache_creation_input_tokens:10,
    prompt_tokens_details:{cached_tokens:50},completion_tokens_details:{reasoning_tokens:8},secret:'hidden'})
  assert.deepEqual([u.input,u.output,u.cached,u.uncached,u.creation,u.reasoning,u.visible,u.total],[80,14,50,30,10,8,6,94])
  assert.doesNotMatch(JSON.stringify(u),/hidden/)
  assert.equal(readUsage({prompt_tokens:12,prompt_cache_hit_tokens:2}).uncached,10)
  assert.equal(readUsage({completion_tokens:3,completion_tokens_details:{rejected_prediction_tokens:1}}).visible,undefined)
  assert.deepEqual(totals({requests:0},[{status:'partial'}]),{requests:1,partial:true,input:undefined,output:undefined})
})
test('usage-only SSE, timings on previous event, and one unsupported stream option retry',async()=>{
  const bodies=[]
  const response=await openAI.complete({...request,fetcher:async(_,init)=>{
    bodies.push(JSON.parse(init.body))
    if(bodies.length===1) return json({error:{message:'Unsupported parameter stream_options'}},400)
    return new Response('data: {"choices":[{"delta":{"content":"Yes"},"finish_reason":"stop"}],"timings":{"prompt_ms":3.5}}\n\ndata: {"usage":{"prompt_tokens":9,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      {headers:{'Content-Type':'text/event-stream'}})
  }},()=>{})
  assert.equal(bodies.length,2)
  assert.equal(bodies[0].stream_options.include_usage,true)
  assert.equal(bodies[1].stream_options,undefined)
  assert.equal(response.usage.input,9)
  assert.equal(response.usage.timings.prompt_ms,3.5)
})
test('only verified pre-response rejections qualify for overflow recovery',async()=>{
  await assert.rejects(openAI.complete({...request,fetcher:async()=>overflow()},()=>{}),ContextOverflow)
  for(const error of [json({error:{message:'Bad model'}},400),json({error:{code:'context_length_exceeded'}},500),
    new Response('data: {"choices":[{"delta":{"content":"already sent"}}]}\n\ndata: {"error":{"code":"context_length_exceeded"}}\n\n')]) {
    let calls=0
    await assert.rejects(openAI.complete({...request,fetcher:async()=>{calls++;return error}},()=>{}),e=>!(e instanceof ContextOverflow))
    assert.equal(calls,1)
  }
})
test('adaptive windows, separate input, runtime cap, overrides and unknowns',()=>{
  for(const k of [8,16,32,64,128,192,256]) {
    const window=k*1024
    const b=budget({contextLength:window},{})
    assert.equal(b.hard,window-Math.min(window/4,8192))
    assert.equal(b.threshold,b.hard-Math.ceil(b.hard*.15))
    assert.ok(b.recent<=b.threshold/4 && b.summary<=window/8)
  }
  assert.equal(budget({inputLimit:4000},{window:8192},2000).hard,4000)
  assert.equal(budget({contextLength:262144},{window:131072},undefined,65536).window,65536)
  assert.equal(budget({},{}).hard,undefined)
  assert.equal(budget({},{window:8192,reserve:999999}).threshold>0,true)
  assert.throws(()=>preferences({percent:120}))
  assert.throws(()=>budget({},{window:4096,budget:4096}))
})
test('template probe is loopback-only, uses full request, deduplicates, and calibrates only matching models',async()=>{
  const calls=[]
  const dest={...request,fetcher:async(url,init)=>{
    calls.push([url.pathname,init.body&&JSON.parse(init.body)])
    if(url.pathname==='/props') return json({basalt:{},model_alias:'fixture',default_generation_settings:{n_ctx:4096}})
    return url.pathname==='/apply-template'?json({prompt:'rendered-template'}):json({tokens:[1,2,3]})
  }}
  const meter=new Meter(dest,request.model,'local','measurement')
  await meter.detect(request.signal)
  const body={messages:[user('hello')],tools:[{function:{name:'fixture'}}]}
  const count=await meter.measure(body,request.signal)
  assert.equal(count.source,'local estimate')
  assert.equal(count.tokens,3)
  assert.deepEqual(calls[1][1],body)
  assert.equal(calls[2][1].parse_special,true)
  await meter.measure(body,request.signal)
  meter.observe(body,200)
  assert.ok(meter.fallback({...body,messages:[...body.messages,{role:'tool',content:'observation'}]}).tokens>200)
  const other=new Meter({...dest,url:'https://example.org/v1'},{id:'different'},'local','measurement')
  await other.detect(request.signal)
  assert.equal(other.fallback(body).source,'estimated')
  assert.equal(calls.length,3)
  assert.ok(estimate('漢字漢字')>estimate('abcd'))
})
test('dynamic groups, sticky selection, MCP discovery, revocation and disabled mode',async()=>{
  const r=new Registry()
  for(const [id,names] of [['filesystem',['read_file','edit_file']],['search',['web_search']],['execution',['exec_command']]]) {
    r.attach('native:'+id,id,names.map(name=>({name,inputSchema:{type:'object'}})),async()=>{},'builtin')
  }
  const [tool,denied]=r.attach('external','Calendar',['events','hidden'].map(name=>({name,inputSchema:{type:'object'}})),async()=>{})
  r.set(denied,true,'deny')
  const dynamic=()=>new Selection('dynamic',()=>r.available())
  const s=dynamic()
  const names=prompt=>s.select([user(prompt)]).tools.map(t=>t.name)
  assert.deepEqual(names('hello'),[])
  assert.deepEqual(names('organize my day'),['discover_tools'])
  assert.deepEqual(names('read file'),['discover_tools','read_file'])
  assert.deepEqual(names('run tests and search web'),['discover_tools','exec_command','read_file','web_search'])
  assert.deepEqual(names('continue'),names('continue'))
  assert.equal(new Selection('none',()=>r.available()).select(history).tools.length,0)
  assert.ok(dynamic().select([user('calendar')]).tools.includes(tool))
  const d=s.select([]).tools.find(x=>x.name==='discover_tools')
  const result=await d.invoke('',{activate:[tool.name,denied.name]})
  assert.doesNotMatch(JSON.stringify(result),/hidden/)
  assert.ok(names('continue').includes(tool.name))
  assert.equal(tool.permission,'ask')
  r.set(tool,false,'ask')
  assert.ok(!names('continue').includes(tool.name))
})
test('manual checkpoint survives restart, preserves original history, invalidates on edits and isolates model scopes',async t=>{
  const {create,requests,events}=setup(t)
  const agent=create(()=>reply(summary),{config:{manual:true}})
  await agent.start()
  assert.equal(agent.run.state,'completed',agent.run.error)
  assert.deepEqual(agent.options.history,history)
  assert.equal(requests[0].tools,undefined)
  assert.ok(events.some(e=>e.run.context?.compacting))
  const cp=agent.run.context.checkpoint
  assert.ok(cp.before.tokens>cp.after.tokens)
  const next=create(()=>reply())
  await next.start()
  assert.equal(next.run.context.checkpoint.id,cp.id)
  assert.equal(next.run.context.session.requests,2)
  assert.equal(next.run.context.run.requests,1)
  assert.equal(requests[1].messages[1].role,'assistant')
  assert.equal(requests[1].messages.at(-1).content,history.at(-1).content)
  for(const options of [{history:[user('edited'),...history.slice(1)]},{config:{scope:'other'}},{config:{revisions:['changed']}}]) {
    const a=create(()=>reply(),options)
    await a.start()
    assert.equal(a.run.context.checkpoint,undefined)
  }
})
test('automatic compaction is based on prompt, not cumulative usage',async t=>{
  const {create}=setup(t)
  const settings={window:4096,budget:600,percent:80,recent:0}
  const a=create(body=>reply(body.stream?'ok':summary,{prompt_tokens:2500,completion_tokens:100}),{config:{settings,generation:{stream:true}}})
  await a.start()
  assert.equal(a.run.state,'completed',a.run.error)
  assert.equal(a.run.context.checkpoint.reason,'threshold')
  assert.deepEqual(a.run.context.attempts.map(t=>t.kind),['summary','chat'])
  assert.equal(a.run.context.run.input,5000)
  assert.notEqual(a.run.context.count.tokens,5000)
})
test('overflow gets a single bounded recovery; second rejection is terminal',async t=>{
  const {create,requests}=setup(t)
  const agent=create(body=>body.max_tokens?reply(summary):overflow())
  await agent.start()
  assert.equal(agent.run.state,'failed')
  assert.deepEqual(agent.run.context.attempts.map(t=>t.status),['overflow','complete','overflow'])
  assert.equal(requests.length,3)
})
test('overflow after dispatch retries inference only and keeps the exact assistant/result pair',async t=>{
  const {create,registry,requests}=setup(t)
  let dispatched=0
  const [tool]=registry.attach('native:fixture','Fixture',[{name:'record',inputSchema:{type:'object'}}],
    async()=>{dispatched++;return {content:[{type:'text',text:'Recorded'}]}},'builtin')
  registry.set(tool,true,'allow')
  const call={id:'one',type:'function',function:{name:'record',arguments:'{}'}}
  const agent=create(body=>{
    if(requests.length===1) return json({choices:[{finish_reason:'tool_calls',message:{tool_calls:[call]}}]})
    if(requests.length===2) return overflow()
    return reply(body.tools?'Done':summary)
  })
  await agent.start()
  assert.equal(agent.run.state,'completed',agent.run.error)
  assert.equal(dispatched,1)
  assert.deepEqual(requests[3].messages.slice(-2),requests[1].messages.slice(-2))
  assert.equal(requests[3].messages.at(-1).tool_call_id,'one')
  assert.equal(agent.run.context.run.requests,4)
})
test('a truncated checkpoint cannot replace the prior history even with valid headings',async t=>{
  const {create}=setup(t)
  const a=create(()=>json({choices:[{finish_reason:'length',message:assistant(summary)}]}),{config:{manual:true}})
  await a.start()
  assert.equal(a.run.state,'failed')
  assert.equal(a.run.context.checkpoint,undefined)
})
test('browser revisions survive journal eviction without losing disclosure restrictions',async t=>{
  const {create}=setup(t)
  const revisions=['one','two','three']
  const expanded=[history[0],{role:'assistant',content:'',tool_calls:[{id:'tool',type:'function',function:{name:'read_file',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'tool',content:'fixture'},...history.slice(1)]
  const a=create(()=>reply(summary),{history:expanded,config:{revisions,manual:true,boundaries:new Map([[0,0],[1,1],[2,4]])}})
  a.run.localData=true
  await a.start()
  assert.equal(a.run.state,'completed',a.run.error)
  const config={boundaries:new Map([[0,0],[1,1],[2,2]]),revisions}
  const b=create(()=>reply(),{config:{...config,priorLocal:true}})
  await b.start()
  assert.equal(b.run.context.checkpoint.id,a.run.context.checkpoint.id)
  assert.equal(b.run.inspector.request.messages.at(-1).content,history.at(-1).content)
  const c=create(()=>reply(),{config})
  await c.start()
  assert.equal(c.run.context.checkpoint,undefined)
})
test('failures, cancellation and non-reducing summaries never install a checkpoint',async t=>{
  const {create,dir}=setup(t)
  for(const text of ['invalid',summary+'x'.repeat(8000)]) {
    const agent=create(()=>reply(text),{config:{manual:true}})
    await agent.start()
    assert.equal(agent.run.state,'failed')
  }
  const agent=create(()=>{agent.cancel();return reply(summary)},{config:{manual:true}})
  await agent.start()
  assert.equal(agent.run.state,'cancelled')
  assert.equal(JSON.parse(readFileSync(join(dir,'contexts.json')))[0].checkpoints.length,0)
})
test('oversized user input fails before transport; observation previews preserve failure and IDs',async t=>{
  const {create,requests}=setup(t)
  const agent=create(()=>reply(),{history:[user('X'.repeat(50000))],config:{settings:{window:8192}}})
  await agent.start()
  assert.equal(agent.run.state,'failed')
  assert.equal(requests.length,0)
  const m={role:'tool',tool_call_id:'example',content:JSON.stringify({isError:true,output:'x'.repeat(30000),exitCode:7})}
  const [preview]=observations([m],900,true)
  assert.equal(preview.tool_call_id,'example')
  assert.match(preview.content,/isError.*true/)
  assert.match(preview.content,/exitCode.*7/)
  assert.ok(preview.content.length<m.content.length)
})
