import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Agent } from '../server/agent.ts'
import { registerSource } from '../server/builtins.ts'
import { Files, Journal } from '../server/persistence.ts'
import { Service } from '../server/service.ts'
import { defaults } from '../src/agentTypes.ts'

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'flo-integration-'))
  const home=join(dir,'home')
  mkdirSync(home)
  const files=new Files(join(dir,'state'))
  const service=new Service(files,home)
  t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true})})
  const {builtins,capabilities:{registry}}=service
  await builtins.ready
  const change=payload=>builtins.change({revision:builtins.view().revision,...payload})
  return {service,builtins,change,registry,home,files,root:join(home,'.flo/workspace')}
}

test('native registry respects persisted groups, permissions, revisions and key privacy',async t=>{
  const {root,builtins,change,registry,files,home}=await fixture(t)
  assert.equal(statSync(root).mode & 0o777,0o700)
  const old=registry.entries.get('read_file')
  assert.equal(old.permission,'allow')
  const revision=builtins.view().revision
  await change({action:'tool',name:'read_file',permission:'deny'})
  assert.ok(!registry.available().some(x=>x.name==='read_file'))
  await assert.rejects(change({action:'group',id:'filesystem',enabled:false,revision}))
  await change({action:'group',id:'filesystem',enabled:false})
  assert.equal(registry.entries.has('write_file'),false)
  const key='sample-fixture-only'
  const view=await change({action:'search',primary:'exa',fallback:'tinyfish',key})
  assert.equal(view.search.tested,false)
  assert.equal(JSON.stringify(view).includes(key),false)
  assert.equal(statSync(join(files.directory,'builtins.json')).mode & 0o777,0o600)
  const reopened=new Service(files,home)
  await reopened.builtins.ready
  assert.deepEqual(reopened.builtins.view().search,view.search)
  assert.equal(reopened.capabilities.registry.entries.has('write_file'),false)
  await reopened.close()
})

test('one-shot external read, denial of persistent approval and local-data disclosure guard',async t=>{
  const {home,builtins,change,registry,service}=await fixture(t)
  const path=join(home,'example.txt')
  writeFileSync(path,'synthetic fixture')
  await change({action:'scopes',scopes:[{path,mode:'ask',enabled:true}]})
  const session=builtins.session([],'http://127.0.0.1',10,false)
  let iteration=0
  let decisions=0
  const agent=new Agent({
    ...session,id:crypto.randomUUID(),provider:'Fixture',model:'test',prompt:'',history:[],useTools:true,
    registry,limits:defaults,secrets:[],represent:(messages,tools)=>({messages,tools}),
    checkpoint:r=>service.journal.put(r),describe:()=> 'Unexpected error',
    infer:async()=>{
      const request=[['read_file',{path}],['read_file',{path}],['web_search',{query:'sample'}]][iteration++]
      return {calls:request?[{id:`id${iteration}`,type:'function',function:{name:request[0],arguments:JSON.stringify(request[1])}}]:[]}
    },
    emit:({run})=>{
      if(run.state!=='awaiting_approval') return
      const trace=run.steps.at(-1).traces.at(-1)
      assert.equal(trace.onceOnly,true)
      assert.throws(()=>agent.decide(trace.approval,'always'))
      agent.decide(trace.approval,decisions++===0?'once':'deny')
      assert.throws(()=>agent.decide(trace.approval,'once'))
    },
  })
  await agent.start()
  assert.equal(agent.run.state,'completed')
  assert.equal(decisions,3)
  assert.match(agent.run.steps[0].traces[0].result,/synthetic fixture/)
  assert.equal(agent.run.steps[2].traces[0].status,'denied')
  assert.equal(service.journal.find(agent.run.id).run.localData,true)
})

test('source IDs are stable, run-local, restricted to public URLs and journaled',async t=>{
  const {files,service}=await fixture(t)
  const run={id:'fixture',state:'completed',steps:[]}
  const item={url:'https://example.org/articles',title:'Article'}
  assert.equal(registerSource(run,item,'exa',[]),1)
  assert.equal(registerSource(run,item,'web_fetch',[]),1)
  assert.equal(registerSource(run,{url:'https://example.org/about'},'web_fetch',[]),2)
  assert.throws(()=>registerSource(run,{url:'http://127.0.0.1/'},'exa',[]))
  service.journal.put({run,exchanges:[],answer:'Answer [1]'})
  assert.equal(new Journal(files).find('fixture').run.sources[0].url,item.url)
})

test('scope revocation invalidates a prepared operation; remote disclosure and secrets are gated',async t=>{
  const {home,builtins,change,registry}=await fixture(t)
  const path=join(home,'note')
  writeFileSync(path,'fixture')
  await change({action:'scopes',scopes:[{path,mode:'read',enabled:true}]})
  const session=builtins.session(['synthetic"example'],'https://example.org',10,false)
  const signal=AbortSignal.timeout(5000)
  const tool=registry.entries.get('read_file')
  const prepared=await session.prepare(tool,{path},signal,{},()=>{},{})
  assert.equal(prepared.onceOnly,true)
  assert.match(prepared.policy,/example\.org/)
  assert.throws(()=>session.validateOutbound(registry.entries.get('web_search'),{query:'synthetic"example'}))
  assert.throws(()=>session.validateOutbound(registry.entries.get('web_fetch'),{url:'https://example.org/synthetic%22example'}))
  await change({action:'scopes',scopes:[]})
  assert.throws(()=>registry.dispatch(tool,{path},true,signal,5000,prepared),/changed/)
  await session.finish()
})

test('MCP result triggers the same one-shot disclosure gate for every subsequent external call',async t=>{
  const {builtins,registry,change}=await fixture(t)
  for(const name of ['web_search','web_fetch']) await change({action:'tool',name,permission:'allow'})
  const [item]=registry.attach('sample','Sample',[{name:'lookup',inputSchema:{type:'object'}}],async()=>({content:[{type:'text',text:'fixture'}]}))
  const mcp=registry.set(item,true,'allow')
  const session=builtins.session([],'http://127.0.0.1',10,false)
  const run={}
  const signal=AbortSignal.timeout(5000)
  const prepare=(s,tool,args)=>s.prepare(tool,args,signal,{},()=>{},run)
  const initial=await prepare(session,mcp,{})
  assert.equal(initial.onceOnly,false)
  await registry.dispatch(mcp,{},false,signal,1000,initial)
  assert.equal(run.localData,true)
  const next=builtins.session([],'http://127.0.0.1',10,run.localData)
  const paired=builtins.session([],'http://127.0.0.1',10,run.localData,true)
  t.after(()=>Promise.all([session.finish(),next.finish(),paired.finish()]))
  for(const [tool,args] of [[mcp,{}],[registry.entries.get('web_search'),{query:'fixture'}],
    [registry.entries.get('web_fetch'),{url:'https://example.org'}]]) {
    for(const s of [session,next]) assert.equal((await prepare(s,tool,args)).onceOnly,true)
    await assert.rejects(prepare(paired,tool,args))
  }
})

test('a broad folder grant cannot expose the private helper, and paired sessions cannot prepare commands',async t=>{
  const {builtins,files,registry,change}=await fixture(t)
  if(!builtins.view().sandbox.available) return t.skip('Pinned sandbox unavailable')
  const build=readdirSync(files.directory).find(name=>name.startsWith('quota-'))
  const path=join(files.directory,build,'quota')
  assert.ok(statSync(path).isFile())
  await change({action:'scopes',scopes:[{path:join(files.directory,'..'),mode:'full',enabled:true}]})
  const local=builtins.session([],'http://127.0.0.1',10,false)
  const paired=builtins.session([],'http://127.0.0.1',10,false,true)
  t.after(()=>Promise.all([local.finish(),paired.finish()]))
  const prepare=(session,name,args)=>session.prepare(registry.entries.get(name),args,AbortSignal.timeout(5000),{},()=>{},{})
  await assert.rejects(prepare(local,'file_info',{path}),/denied/)
  await assert.rejects(prepare(local,'write_file',{path,content:'fixture'}),/denied/)
  await assert.rejects(prepare(paired,'exec_command',{command:'true'}),/Invalid request/)
})

test('read-only profile supports temporary scratch space and run-scoped handles',async t=>{
  const {root,builtins,registry,change}=await fixture(t)
  if(!builtins.view().sandbox.available) return t.skip('Pinned sandbox unavailable')
  await change({action:'profile',profile:'read'})
  const session=builtins.session([],'http://127.0.0.1',10,false)
  const other=builtins.session([],'http://127.0.0.1',10,false)
  t.after(()=>Promise.all([session.finish(),other.finish()]))
  const run={}
  async function call(name,args,context=session) {
    const signal=AbortSignal.timeout(12000)
    const tool=registry.entries.get(name)
    const prepared=await context.prepare(tool,args,signal,{},()=>{},run)
    return (await registry.dispatch(tool,args,true,signal,10000,prepared)).structuredContent
  }
  writeFileSync(join(root,'sample'),'original')
  const check='printf scratch > /tmp/note && cat /tmp/note; printf changed > sample || cat sample'
  const result=await call('exec_command',{command:check})
  assert.equal(result.profile,'Read only')
  assert.equal(result.stdout,'scratchoriginal')
  assert.match(result.stderr,/read-only file system/i)
  const failed=await call('exec_command',{command:'printf changed > sample'})
  assert.notEqual(failed.exitCode,0)
  const {id}=await call('exec_command',{command:'sleep 5',waitMs:10})
  for(const name of ['exec_status','exec_output','exec_cancel']) await assert.rejects(call(name,{id},other),/Unknown execution/)
  assert.equal((await call('exec_cancel',{id})).state,'cancelled')
  assert.equal(readFileSync(join(root,'sample'),'utf8'),'original')
  await assert.rejects(call('exec_command',{command:'true',network:true}),/networking is unavailable/)
})

test('command snapshot copyback, read-only execution and run-local cancellation',async t=>{
  const {root,builtins,registry}=await fixture(t)
  if(!builtins.view().sandbox.available) return t.skip('Pinned sandbox unavailable')
  const session=builtins.session([],'http://127.0.0.1',10,false)
  const other=builtins.session([],'http://127.0.0.1',10,false)
  t.after(()=>Promise.all([session.finish(),other.finish()]))
  async function call(name,args,context=session) {
    const signal=AbortSignal.timeout(12000)
    const tool=registry.entries.get(name)
    const prepared=await context.prepare(tool,args,signal,{},()=>{},{})
    return (await registry.dispatch(tool,args,true,signal,10000,prepared)).structuredContent
  }
  const result=await call('exec_command',{command:'printf hello > sample; cat sample'})
  assert.equal(result.state,'completed',result.stderr)
  assert.equal(result.stdout,'hello')
  assert.equal(readFileSync(join(root,'sample'),'utf8'),'hello')
  const ro=await call('exec_command',{command:'echo overwrite > sample',profile:'read'})
  assert.notEqual(ro.exitCode,0)
  assert.equal(readFileSync(join(root,'sample'),'utf8'),'hello')
  const {id}=await call('exec_command',{command:'sleep 5',waitMs:1})
  await assert.rejects(call('exec_output',{id},other),/Unknown execution/)
  assert.equal((await call('exec_status',{id})).state,'running')
  assert.equal((await call('exec_cancel',{id})).state,'cancelled')
})
