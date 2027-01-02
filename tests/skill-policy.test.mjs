import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Builtins} from '../server/builtins.ts'
import {Files} from '../server/persistence.ts'
import {Registry, availableToPeer} from '../server/registry.ts'
import {normalizeResult} from '../server/redact.ts'
import {skillPage} from '../server/skillTools.ts'
import {Service} from '../server/service.ts'
import {createServer} from 'node:http'
import {once} from 'node:events'

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'flo-skill-policy-'))
  const home=join(dir,'home')
  mkdirSync(home)
  const registry=new Registry()
  const builtins=new Builtins(new Files(join(dir,'state')),registry,home)
  await builtins.ready
  t.after(async()=>{await builtins.close();rmSync(dir,{recursive:true,force:true})})
  let hash='first', draft
  const store=builtins.skills
  builtins.skills={
    close:()=>store.close(),
    load:(name,path,secrets)=>({name,path:path??'SKILL.md',text:('content '+secrets[0]+' ').repeat(1000).replaceAll(secrets[0],'[redacted]'),hash,localData:false}),
    draft:(args,local,secrets)=>{draft={args,local,secrets}},
  }
  return {builtins,registry,changeHash:()=>{hash='second'},getDraft:()=>draft}
}

test('skills obey registry grants and paired allowlist',async t=>{
  const {builtins,registry}=await fixture(t)
  const load=registry.entries.get('load_skill'), draft=registry.entries.get('draft_skill')
  assert.equal(load.serverId,'native:skills')
  assert.equal(availableToPeer(load),true)
  assert.equal(availableToPeer(draft),false)
  assert.equal(load.valid({name:'not valid'}),false)
  assert.equal(draft.valid({name:'ok',description:'',instructions:'x'}),false)
  const paired=builtins.session([],'http://127.0.0.1',10,false,true)
  await assert.rejects(paired.prepare(draft,{name:'ok',description:'test',instructions:'x'},AbortSignal.timeout(1000),{},()=>{},{}))
  const remote=builtins.session([],'https://example.org',10,false,true)
  await assert.rejects(remote.prepare(load,{name:'ok'},AbortSignal.timeout(1000),{},()=>{},{}))
  const prepared=await paired.prepare(load,{name:'ok'},AbortSignal.timeout(1000),{},()=>{},{})
  await builtins.change({revision:builtins.view().revision,action:'tool',name:'load_skill',permission:'deny'})
  assert.throws(()=>registry.dispatch(load,{name:'ok'},true,AbortSignal.timeout(1000),1000,prepared))
})

test('load binds approved hash, pages results and marks private context',async t=>{
  const {builtins,registry,changeHash}=await fixture(t)
  const session=builtins.session(['fixture-secret'],'https://example.org',10,false,false,1024)
  const signal=AbortSignal.timeout(5000), run={}
  const tool=registry.entries.get('load_skill'), args={name:'sample',offset:0}
  const prepare=()=>session.prepare(tool,args,signal,{},()=>{},run)
  const stale=await prepare()
  assert.equal(stale.onceOnly,true)
  changeHash()
  await assert.rejects(registry.dispatch(tool,args,true,signal,1000,stale),/changed/)
  assert.equal(run.localData,undefined)
  const fresh=await prepare()
  const result=await registry.dispatch(tool,args,true,signal,1000,fresh)
  assert.equal(run.localData,true)
  assert.deepEqual(run.skillLoads,[{name:'sample',path:'SKILL.md',hash:'second'}])
  assert.ok(result.structuredContent.nextOffset>0)
  assert.equal(normalizeResult(result,['fixture-secret'],1024).truncated,false)
  assert.equal(JSON.stringify(result).includes('fixture-secret'),false)
  assert.deepEqual(Object.keys(result.structuredContent),['name','path','text','offset','nextOffset'])
  const search=registry.entries.get('web_search')
  assert.equal((await session.prepare(search,{query:'sample'},signal,{},()=>{},run)).onceOnly,true)
})

test('skill pagination never splits surrogate pairs or accepts an offset inside one',()=>{
  const item={name:'sample',path:'SKILL.md',text:'😀'.repeat(1000),hash:'hidden',localData:true}
  let offset=0, joined=''
  do {
    const page=skillPage(item,offset,1024)
    assert.ok(!/[\uD800-\uDBFF]$/.test(page.text))
    assert.ok(!/^[\uDC00-\uDFFF]/.test(page.text))
    joined+=page.text
    offset=page.nextOffset
  } while(offset!==null)
  assert.equal(joined,item.text)
  assert.throws(()=>skillPage(item,1,1024),/offset/)
})

test('draft inherits private context, withholds content and passes secrets to store',async t=>{
  const {builtins,registry,getDraft}=await fixture(t)
  const session=builtins.session(['fixture-secret'],'http://127.0.0.1',10,false)
  const signal=AbortSignal.timeout(5000), run={localData:true}
  const tool=registry.entries.get('draft_skill')
  const args={name:'sample',description:'description',instructions:'fixture-secret'}
  const prepared=await session.prepare(tool,args,signal,{},()=>{},run)
  const result=await registry.dispatch(tool,args,true,signal,1000,prepared)
  assert.equal(getDraft().local,true)
  assert.deepEqual(getDraft().secrets,['fixture-secret'])
  assert.equal(JSON.stringify(result).includes('fixture-secret'),false)
  const paired=builtins.session([],'http://127.0.0.1',10,false,true)
  await assert.rejects(paired.prepare(registry.entries.get('web_search'),{query:'sample'},signal,{},()=>{},run))
})

test('unsafe skill storage disables skills without disabling the service',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flo-unsafe-skill-store-'))
  const home=join(dir,'home')
  mkdirSync(home)
  const files=new Files(join(dir,'state'))
  const target=join(dir,'unsafe-target')
  mkdirSync(target)
  symlinkSync(target,join(files.directory,'skills'))
  const service=new Service(files,home)
  const local=createServer((req,res)=>service.handle(req,res)).listen(0,'127.0.0.1')
  const provider=createServer(async(req,res)=>{
    for await(const _ of req) { /* consume the synthetic inference request */ }
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'Synthetic response'},finish_reason:'stop'}]}))
  }).listen(0,'127.0.0.1')
  t.after(async()=>{
    local.closeAllConnections();local.close();provider.closeAllConnections();provider.close()
    await service.close();rmSync(dir,{recursive:true,force:true})
  })
  await Promise.all([once(local,'listening'),once(provider,'listening')])
  await service.builtins.ready
  assert.equal(service.builtins.skills,undefined)
  assert.equal(service.capabilities.registry.entries.has('load_skill'),false)
  assert.equal(service.capabilities.registry.entries.has('draft_skill'),false)
  const origin=`http://127.0.0.1:${local.address().port}`
  const headers={origin,'sec-fetch-site':'same-origin','x-flo':'1','content-type':'application/json'}
  const builtins=await fetch(origin+'/api/builtins',{headers})
  assert.equal(builtins.status,200)
  assert.match((await builtins.json()).groups.find(group=>group.id==='skills').status,/unavailable/i)
  assert.equal((await fetch(origin+'/api/capabilities',{headers})).status,200)
  for(const options of [{headers},{method:'POST',headers,body:JSON.stringify({action:'view',name:'sample'})}]) {
    const response=await fetch(origin+'/api/skills',options)
    assert.equal(response.status,400)
    const result=await response.text()
    assert.match(result,/skills are unavailable/i)
    assert.equal(result.includes(target),false)
  }
  const response=await fetch(origin+'/api/run',{method:'POST',headers,body:JSON.stringify({
    id:crypto.randomUUID(),provider:'Fixture',providerId:'fixture',thread:'sample',
    url:`http://127.0.0.1:${provider.address().port}/v1`,key:'',model:{id:'mock'},mode:'disabled',
    generation:{stream:false},prompt:'',history:[{role:'user',content:'Hello'}],
  })})
  assert.equal(response.status,200)
  const events=(await response.text()).trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(events.at(-1).run.state,'completed')
  assert.match(events.at(-1).raw,/Synthetic response/)
})

test('another shared provider key reaches execution-time draft redaction',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'flo-shared-secret-'))
  const home=join(dir,'home')
  mkdirSync(home)
  const files=new Files(join(dir,'state'))
  const otherKey='fixture-other-provider-credential'
  files.save('remote',{shares:[{provider:{id:'other'},key:otherKey}]})
  const service=new Service(files,home)
  await service.builtins.ready
  await service.builtins.change({revision:service.builtins.view().revision,action:'tool',name:'draft_skill',permission:'ask'})
  const bodyMarker='synthetic-draft-body-marker'
  const requests=[]
  const provider=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks)))
    const first=requests.length===1
    const message=first?{role:'assistant',tool_calls:[{id:'fixture-call',type:'function',function:{
      name:'draft_skill',arguments:JSON.stringify({name:'sample',description:'Synthetic draft',
        instructions:`${bodyMarker} ${otherKey}`}),
    }}]}:{role:'assistant',content:'Draft created.'}
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message,finish_reason:first?'tool_calls':'stop'}]}))
  }).listen(0,'127.0.0.1')
  const local=createServer((req,res)=>service.handle(req,res)).listen(0,'127.0.0.1')
  t.after(async()=>{
    local.closeAllConnections();local.close()
    provider.closeAllConnections();provider.close()
    await service.close()
    rmSync(dir,{recursive:true,force:true})
  })
  await Promise.all([once(provider,'listening'),once(local,'listening')])
  const origin=`http://127.0.0.1:${local.address().port}`
  const headers={origin,'sec-fetch-site':'same-origin','x-flo':'1','content-type':'application/json'}
  const id=crypto.randomUUID()
  const response=await fetch(origin+'/api/run',{method:'POST',headers,body:JSON.stringify({
    id,provider:'Fixture',providerId:'current',thread:'sample',
    url:`http://127.0.0.1:${provider.address().port}/v1`,key:'fixture-current-key',model:{id:'mock'},
    mode:'enabled',generation:{stream:false},prompt:'',history:[{role:'user',content:'Create a draft skill'}],
  })})
  assert.equal(response.status,200)
  const reader=response.body.getReader(), decoder=new TextDecoder()
  let pending='', approval, final, decisions=0
  for (;;) {
    const {value,done}=await reader.read()
    pending+=decoder.decode(value,{stream:!done})
    const lines=pending.split('\n')
    pending=lines.pop()
    for(const line of lines) {
      if(!line) continue
      const event=JSON.parse(line)
      final=event
      if(event.run?.state==='awaiting_approval' && !decisions) {
        approval=JSON.stringify(event)
        const trace=event.run.steps.at(-1).traces.at(-1)
        decisions++
        const decision=await fetch(origin+'/api/decision',{method:'POST',headers,
          body:JSON.stringify({id,approval:trace.approval,decision:'once'})})
        assert.equal(decision.status,200)
      }
    }
    if(done) break
  }
  assert.equal(decisions,1)
  assert.equal(final.run.state,'completed')
  assert.equal(final.run.steps.flatMap(step=>step.traces).find(trace=>trace.name==='draft_skill').status,'completed')
  assert.equal(approval.includes(otherKey),false)
  assert.equal(approval.includes(bodyMarker),false)
  assert.equal(approval.includes('Synthetic draft'),false)
  assert.ok(requests.length>=2)
  assert.equal(JSON.stringify(requests[1]).includes(otherKey),false)
  assert.equal(JSON.stringify(requests[1]).includes(bodyMarker),false)
  const record=service.journal.find(id)
  assert.ok(record)
  assert.equal(JSON.stringify(record).includes(otherKey),false)
  assert.equal(JSON.stringify(record).includes(bodyMarker),false)
  const store=service.builtins.skills
  const item=store.list().find(entry=>entry.name==='sample')
  assert.equal(item.status,'draft')
  const review=store.view({name:item.name,hash:item.hash,status:item.status})
  assert.ok(JSON.stringify(review).includes(bodyMarker))
  assert.ok(JSON.stringify(review).includes('[redacted]'))
  assert.equal(JSON.stringify(review).includes(otherKey),false)
})
