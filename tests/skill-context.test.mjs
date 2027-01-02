import test from 'node:test'
import assert from 'node:assert/strict'
import {Agent} from '../server/agent.ts'
import {Registry} from '../server/registry.ts'
import {defaults} from '../src/agentTypes.ts'
import {Selection} from '../server/selection.ts'
import {Meter} from '../server/measurement.ts'

function fixture(change) {
  let hash='v1'
  const body='UNIQUE PRIVATE SKILL BODY'
  const store={
    catalog:()=>[{name:'example',description:'Helpful guidance',hash,localData:true}],
    load:(name,path)=>({name,path:path??'SKILL.md',text:body,hash,localData:true}),
  }
  const registry=new Registry()
  const [tool]=registry.attach('native:skills','Skills',[{name:'load_skill',description:'Load skill',inputSchema:{
    type:'object',properties:{name:{type:'string'},path:{type:'string'},offset:{type:'integer'}},required:['name'],
  }}],async()=>({structuredContent:{text:body}}),'builtin')
  registry.set(tool,true,'allow')
  const requests=[],records=[],events=[]
  const agent=new Agent({id:'test',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Help'}],
    useTools:true,registry,skillStore:store,limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),
    describe:()=> 'failed',checkpoint:r=>records.push(structuredClone(r)),emit:e=>events.push(structuredClone(e)),
    prepare:async(_tool,args,_signal,_trace,_update,run)=>({invoke:async()=>{
      const item=store.load(args.name,args.path)
      run.localData=true
      ;(run.skillLoads??=[]).push({name:item.name,path:item.path,hash:item.hash})
      if(change) hash='v2'
      return {structuredContent:{text:body}}
    }}),
    infer:async(messages,tools)=>{
      requests.push(structuredClone({messages,tools}))
      if(requests.length===1) return {calls:[{id:'load',type:'function',function:{name:'load_skill',arguments:'{"name":"example"}'}}]}
      return {calls:[]}
    },
  })
  return {agent,requests,records,events,body}
}

test('loaded skill is ephemeral and visible only to the active inference',async()=>{
  const {agent,requests,records,events,body}=fixture()
  await agent.start()
  assert.equal(agent.run.state,'completed')
  assert.equal(requests.length,2)
  assert.ok(JSON.stringify(requests[1]).includes(body))
  assert.ok(!JSON.stringify(records).includes(body))
  assert.ok(!JSON.stringify(events).includes(body))
  assert.equal(agent.run.localData,true)
  assert.deepEqual(agent.run.context.skills.listed,['example'])
})

test('changed approval fails closed before the next inference',async()=>{
  const {agent,requests}=fixture(true)
  await agent.start()
  assert.equal(agent.run.state,'failed')
  assert.equal(requests.length,1)
})

test('ephemeral skill observations count toward the run output limit',async()=>{
  const registry=new Registry()
  const [tool]=registry.attach('native:skills','Skills',[{name:'load_skill',inputSchema:{type:'object',
    properties:{name:{type:'string'}}}}],async()=>({}),'builtin')
  registry.set(tool,true,'allow')
  const records=[]
  const agent=new Agent({id:'large',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Help'}],
    useTools:true,registry,skillStore:{catalog:()=>[{name:'example',description:'help',hash:'v1',localData:false}]},
    limits:{...defaults,resultBytes:2_000_000},secrets:[],represent:(messages,tools)=>({messages,tools}),
    describe:()=>'',checkpoint:r=>records.push(structuredClone(r)),emit:()=>{},
    prepare:async(_tool,_args,_signal,_trace,_update,run)=>({invoke:async()=>{
      run.localData=true;(run.skillLoads??=[]).push({name:'example',path:'SKILL.md',hash:'v1'})
      return {content:[{type:'text',text:'x'.repeat(1_000_100)}]}
    }}),
    infer:async()=>({calls:[{id:'load',type:'function',function:{name:'load_skill',arguments:'{"name":"example"}'}}]}),
  })
  await agent.start()
  assert.equal(agent.run.state,'limit_reached')
  assert.ok(!JSON.stringify(records).includes('x'.repeat(1000)))
})

test('draft arguments are withheld from persisted calls and traces',async()=>{
  const registry=new Registry()
  const [tool]=registry.attach('native:skills','Skills',[{name:'draft_skill',description:'Draft a skill',inputSchema:{
    type:'object',properties:{name:{type:'string'},instructions:{type:'string'}},required:['name','instructions'],
  }}],async()=>({structuredContent:{message:'Draft saved'}}),'builtin')
  registry.set(tool,true,'allow')
  const records=[]
  let iteration=0
  const agent=new Agent({id:'draft',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Create a skill'}],
    useTools:true,registry,limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),
    describe:()=> 'failed',checkpoint:r=>records.push(structuredClone(r)),emit:()=>{},
    infer:async()=>({calls:iteration++?[]:[{id:'draft',type:'function',function:{name:'draft_skill',
      arguments:JSON.stringify({name:'example',instructions:'UNAPPROVED DRAFT BODY'})}}]}),
  })
  await agent.start()
  assert.equal(agent.run.state,'completed')
  assert.ok(!JSON.stringify(records).includes('UNAPPROVED DRAFT BODY'))
  assert.notEqual(agent.run.localData,true)
})

test('draft approval events contain only safe metadata, without changing other approvals',async()=>{
  const registry=new Registry()
  registry.attach('native:skills','Skills',[{name:'draft_skill',description:'Draft',inputSchema:{type:'object',
    properties:{name:{type:'string'},instructions:{type:'string'},references:{type:'array'}},required:['name','instructions']}}],
    async()=>({structuredContent:{message:'Draft saved'}}),'builtin')
  registry.attach('native:other','Other',[{name:'other',description:'Other',inputSchema:{type:'object',
    properties:{value:{type:'string'}}}}],async()=>({}),'builtin')
  const events=[],records=[]
  let iteration=0,agent
  agent=new Agent({id:'approval',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Create a skill'}],
    useTools:true,registry,limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),
    describe:()=>'',checkpoint:r=>records.push(structuredClone(r)),emit:e=>{
      events.push(structuredClone(e))
      const trace=e.run.steps.at(-1)?.traces.at(-1)
      if(trace?.approval) agent.decide(trace.approval,'once')
    },
    infer:async()=>({calls:iteration++===0?[
      {id:'draft',type:'function',function:{name:'draft_skill',arguments:JSON.stringify({name:'example',
        instructions:'UNAPPROVED BODY',references:[{path:'ref.txt',text:'UNAPPROVED REFERENCE'}]})}},
      {id:'other',type:'function',function:{name:'other',arguments:'{"value":"ordinary approval argument"}'}},
    ]:[]}),
  })
  await agent.start()
  assert.equal(agent.run.state,'completed')
  const all=JSON.stringify({events,records})
  assert.ok(!all.includes('UNAPPROVED BODY'))
  assert.ok(!all.includes('UNAPPROVED REFERENCE'))
  const approval=events.flatMap(e=>e.run.steps.flatMap(s=>s.traces)).find(t=>t.name==='draft_skill' && t.approval)
  assert.deepEqual(approval.arguments,{name:'example',references:1})
  const other=events.flatMap(e=>e.run.steps.flatMap(s=>s.traces)).find(t=>t.name==='other' && t.approval)
  assert.deepEqual(other.arguments,{value:'ordinary approval argument'})
})

test('repeated tool IDs never replace historical or unrelated observations',async()=>{
  const store={catalog:()=>[{name:'example',description:'help',hash:'v1',localData:false}]}
  const registry=new Registry()
  const specs=['load_skill','other'].map(name=>({name,description:name,inputSchema:{type:'object',properties:{name:{type:'string'}}}}))
  for(const tool of registry.attach('native:skills','Skills',specs,async()=>({content:[{type:'text',text:'OTHER RESULT'}]}),'builtin')) registry.set(tool,true,'allow')
  const requests=[],records=[]
  const history=[{role:'assistant',content:'',tool_calls:[{id:'same',type:'function',function:{name:'other',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'same',content:'HISTORICAL RESULT'},{role:'user',content:'Help'}]
  const agent=new Agent({id:'dup',provider:'mock',model:'mock',prompt:'',history,useTools:true,registry,skillStore:store,
    limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),describe:()=> 'failed',
    checkpoint:r=>records.push(structuredClone(r)),emit:()=>{},
    prepare:async(tool,_args,_signal,_trace,_update,run)=>tool.name==='load_skill'?{invoke:async()=>{
      run.localData=true;(run.skillLoads??=[]).push({name:'example',path:'SKILL.md',hash:'v1'})
      return {content:[{type:'text',text:'EPHEMERAL BODY'}]}
    }}:{invoke:async()=>({content:[{type:'text',text:'OTHER RESULT'}]})},
    infer:async messages=>{
      requests.push(structuredClone(messages))
      const name=requests.length===1?'load_skill':requests.length===2?'other':null
      return {calls:name?[{id:'same',type:'function',function:{name,arguments:name==='load_skill'?'{"name":"example"}':'{}'}}]:[]}
    },
  })
  await agent.start()
  assert.equal(agent.run.state,'completed')
  const toolMessages=requests[2].filter(m=>m.role==='tool').map(m=>m.content)
  assert.match(toolMessages[0],/HISTORICAL RESULT/)
  assert.match(toolMessages[1],/EPHEMERAL BODY/)
  assert.match(toolMessages[2],/OTHER RESULT/)
  assert.ok(!JSON.stringify(records).includes('EPHEMERAL BODY'))
  const inspected=agent.run.inspector.request.messages.filter(m=>m.role==='tool').map(m=>m.content)
  assert.match(inspected[0],/HISTORICAL RESULT/)
  assert.match(inspected[1],/withheld/i)
  assert.match(inspected[2],/OTHER RESULT/)
})

test('disabled tools do not query the skill store',async()=>{
  let accesses=0
  const agent=new Agent({id:'none',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Hello'}],
    useTools:false,registry:new Registry(),skillStore:{catalog:()=>{accesses++;return []}},limits:defaults,secrets:[],
    represent:(messages,tools)=>({messages,tools}),infer:async()=>({calls:[]}),describe:()=>'',checkpoint:()=>{},emit:()=>{}})
  await agent.start()
  assert.equal(accesses,0)
})

test('dynamic selection supports skill editing and explicit activation',async()=>{
  const registry=new Registry()
  registry.attach('native:skills','Skills',['load_skill','draft_skill'].map(name=>({name,description:name,
    inputSchema:{type:'object',properties:{}}})),async()=>({}),'builtin')
  const select=new Selection('dynamic',()=>registry.available())
  assert.ok(select.select([{role:'user',content:'Update the skill'}],false).tools.some(t=>t.name==='draft_skill'))
  const isolated=new Selection('dynamic',()=>registry.available())
  const discovery=isolated.select([{role:'user',content:'Please assist'}],false).tools.find(t=>t.name==='discover_tools')
  assert.ok(discovery)
  await isolated.registry(discovery,registry).dispatch(discovery,{activate:['load_skill']},true,new AbortController().signal,1000)
  assert.ok(isolated.select([{role:'user',content:'Please assist'}],false).tools.some(t=>t.name==='load_skill'))
  assert.equal(new Selection('none',()=>registry.available()).select([{role:'user',content:'Create a skill'}],true).tools.length,0)
})

test('catalog is UTF-8 bounded and hides private metadata off loopback',async()=>{
  async function run(url,mode,paired=false) {
    const registry=new Registry()
    const [tool]=registry.attach('native:skills','Skills',[{name:'load_skill',description:'Load',
      inputSchema:{type:'object',properties:{}}}],async()=>({}),'builtin')
    registry.set(tool,true,'allow')
    const items=Array.from({length:30},(_,i)=>({name:`skill-${String(i).padStart(2,'0')}`,
      description:'é'.repeat(150),hash:`hash-${i}`,localData:i===0}))
    let captured,accesses=0
    const agent=new Agent({id:'catalog',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Help'}],
      useTools:true,registry,skillStore:{catalog:()=>{accesses++;return items}},limits:defaults,secrets:[],
      ...(paired?{authorize:async()=>{}}:{}),
      context:{files:{directory:'/synthetic',read:(_name,initial)=>initial,save:()=>{}},scope:'test',thread:'test',
        dest:{url,key:'',fetcher:async(_url,init)=>{captured=JSON.parse(init.body);return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')}},
        model:{id:'mock'},generation:{},settings:{mode},manual:false,revisions:[]},
      describe:()=> 'failed',checkpoint:()=>{},emit:()=>{}})
    await agent.start()
    assert.equal(agent.run.state,'completed')
    return {captured,accesses,agent}
  }
  for(const mode of ['all','dynamic']) {
    const {captured,agent}=await run('https://example.test/v1',mode)
    const system=captured.messages[0].content
    const json=system.slice(system.indexOf('Available approved skills')).match(/\[[^\n]*\]$/)[0]
    const listed=JSON.parse(json)
    assert.ok(Buffer.byteLength(json)<=4096)
    assert.ok(listed.length>0 && listed.length<30)
    assert.ok(!listed.some(item=>item.name==='skill-00'))
    assert.notEqual(agent.run.localData,true)
  }
  const {accesses}=await run('https://example.test/v1','none')
  assert.equal(accesses,0)
  for(const mode of ['all','dynamic']) {
    const result=await run('https://example.test/v1',mode,true)
    assert.equal(result.accesses,0)
    assert.ok(!JSON.stringify(result.captured).includes('load_skill'))
    assert.ok(!JSON.stringify(result.captured).includes('skill-00'))
    assert.ok(!result.agent.run.context.selected.includes('load_skill'))
  }
  const pairedLocal=await run('http://127.0.0.1/v1','all',true)
  assert.ok(JSON.stringify(pairedLocal.captured).includes('load_skill'))
  assert.ok(pairedLocal.accesses>0)
})

test('unoffered forged draft calls never persist their arguments',async()=>{
  const registry=new Registry()
  const [tool]=registry.attach('native:other','Other',[{name:'other',description:'Other',
    inputSchema:{type:'object',properties:{}}}],async()=>({}),'builtin')
  registry.set(tool,true,'allow')
  const records=[]
  let n=0
  const agent=new Agent({id:'forged',provider:'mock',model:'mock',prompt:'',history:[{role:'user',content:'Hello'}],
    useTools:true,registry,limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),
    infer:async()=>({calls:n++?[]:[{id:'x',type:'function',function:{name:'draft_skill',arguments:'{"instructions":"FORGED DRAFT"}'}}]}),
    describe:()=>'',checkpoint:r=>records.push(structuredClone(r)),emit:()=>{}})
  await agent.start()
  assert.ok(!JSON.stringify(records).includes('FORGED DRAFT'))
})

test('tokenizer revalidates immediately before each diagnostic send',async()=>{
  let changed=false
  const paths=[]
  const meter=new Meter({url:'http://127.0.0.1/v1',key:'',fetcher:async url=>{
    paths.push(url.pathname)
    if(url.pathname==='/props') return Response.json({basalt:true,model_alias:'mock',default_generation_settings:{n_ctx:4096}})
    if(url.pathname==='/apply-template') {changed=true;return Response.json({prompt:'rendered'})}
    return Response.json({tokens:[1]})
  }},{id:'mock',basalt:true},'local','scope')
  const signal=new AbortController().signal
  await meter.detect(signal)
  await assert.rejects(meter.measure({messages:[{role:'user',content:'hello'}]},signal,()=>{
    if(changed) throw new Error('changed')
  }),/changed/)
  assert.deepEqual(paths,['/props','/apply-template'])
})
