import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Files } from '../server/persistence.ts'
import { Service } from '../server/service.ts'
import {modeInstructions} from '../server/modes.ts'
import { startMockHttp } from './fixtures/mcp-mock.mjs'
import { streamingText } from '../server/redact.ts'

test('streaming masks partial known credentials and keeps unrelated numeric flags usable', () => {
  const secrets = ['fixtureABCfixture','1']
  assert.equal(streamingText('Output: fixtureABC', secrets), 'Output: ')
  assert.equal(streamingText('Output: fixtureABCfixture', secrets), 'Output: [redacted]')
  assert.equal(streamingText('Output: 123', secrets), 'Output: 123')
})

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}`
}
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flo-service-'))
  const service = new Service(new Files(join(dir,'state')),dir)
  t.after(async () => { await service.close(); rmSync(dir, {recursive:true,force:true}) })
  const origin = await listen(t, (req,res) => service.handle(req,res))
  const api = (route, data, headers={}) => fetch(`${origin}/api/${route}`, {
    method: data ? 'POST' : 'GET', body: Buffer.isBuffer(data)?data:JSON.stringify(data),
    headers: { origin, 'sec-fetch-site':'same-origin', 'x-flo':'1', 'content-type':'application/json', ...headers },
  })
  return { api, service, dir:service.journal.files.directory }
}

test('host enforces discovered media and overrides; only inference receives bytes',async t=>{
  const {api,service}=await fixture(t)
  const received=[]
  const url=await listen(t,async(req,res)=>{
    if(req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'vision',input_modalities:['image']},{id:'plain'}]}))
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    received.push(JSON.parse(Buffer.concat(chunks)))
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture'}}],usage:{prompt_tokens:512,completion_tokens:3}}))
  })
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008020000009091683600000009704859730000000100000001004f25c4d60000001749444154789c63fccb401a602151fda886510d434803006800013bf5a029020000000049454e44ae426082','hex')
  const upload=await api('media',png,{'content-type':'application/octet-stream'})
  assert.equal(upload.status,200)
  const ref=await upload.json()
  const bytes=Buffer.from(await (await api('media/'+ref.hash)).arrayBuffer()).toString('base64')
  assert.ok(bytes.length>40)
  const user={role:'user',content:'Describe',media:[ref]}
  const run=(id,history=[user],agentMode='Chat')=>api('run',{url,key:'',model:{id,image:true,video:true},history,agentMode,
    id:crypto.randomUUID(),providerId:'p',provider:'Example',thread:'fixture',mode:'disabled',generation:{stream:false},prompt:''})
  assert.equal((await run('vision')).status,400)
  assert.equal((await api('discover',{url,key:''})).status,200)
  assert.equal((await run('plain')).status,400)
  assert.equal((await run('vision',[{...user,media:Array(5).fill(ref)}])).status,400)
  assert.equal(received.length,0)
  for(const mode of ['Chat','Plan','Agent']) {
    const response=await run('vision',[user],mode)
    const text=await response.text()
    assert.equal(response.status,200)
    assert.ok(!text.includes(bytes))
    assert.ok(!JSON.stringify(service.journal.records).includes(bytes))
    const final=JSON.parse(text.trim().split('\n').at(-1)).run
    assert.equal(final.usage.input,512)
    assert.equal(final.context.breakdown.media,1024)
    assert.equal(received.at(-1).messages.at(-1).content[0].image_url.url,`data:${ref.type};base64,${bytes}`)
  }
  const follow=[user,{role:'assistant',content:'ok'},{role:'user',content:'next'}]
  await (await run('plain',follow)).text()
  assert.ok(received.at(-1).messages.every(m=>typeof m.content==='string'))
  assert.match(received.at(-1).messages.at(-3).content,/Image omitted/)
  assert.equal((await api('media-models',{url,providerId:'p',modes:{vision:{image:'disabled'},plain:{image:'enabled'}}})).status,200)
  assert.equal((await run('vision')).status,400)
  await (await run('plain')).text()
  assert.ok(Array.isArray(received.at(-1).messages.at(-1).content))
})

test('same-origin service requires browser metadata; no direct dispatch or unconfirmed launch', async t => {
  const {api} = await fixture(t)
  for (const headers of [{origin:'null'}, {origin:'https://example.org'}, {'sec-fetch-site':'cross-site'}, {'x-flo':''}]) {
    assert.equal((await api('capabilities', {action:'connect'}, headers)).status, 403)
  }
  assert.equal((await api('dispatch', {name:'test'})).status, 404)
  const config = {transport:'stdio',name:'Fixture',enabled:true,timeout:3,command:process.execPath,args:['tests/fixtures/mcp-mock.mjs']}
  const state = await (await api('capabilities',{action:'save',config})).json()
  const id = state.servers[0].id
  for (const action of ['test','connect','reconnect']) {
    assert.equal((await api('capabilities',{action,id,revision:state.servers[0].revision})).status,400)
  }
  const revision = state.servers[0].revision
  const changed = await api('capabilities',{action:'save',config:{...config,id,revision,args:[...config.args,'stdio']}})
  assert.equal(changed.status,200)
  assert.equal((await api('capabilities',{action:'connect',id,revision,confirmLaunch:true})).status,400)
  assert.equal((await (await api('capabilities')).json()).servers[0].confirmed,false)
})

test('loopback provider → approved HTTP MCP → native result → answer, protected persistence and invalidation', {timeout:15000}, async t => {
  const {api, dir} = await fixture(t)
  const calls = []
  const mcp = await startMockHttp({observe: event => { if (event.method === 'call') calls.push(event.name) }})
  t.after(() => mcp.close())
  const config = {name:'Calc',transport:'http',enabled:true,timeout:4,url:mcp.url,token:'fixture-token'}
  const change = async data => {
    const reply = await api('capabilities',data)
    const text = await reply.text()
    assert.equal(reply.status,200,text)
    assert.ok(!text.includes('fixture-token'))
    return JSON.parse(text).servers[0]
  }
  const {id,revision} = await change({action:'save',config})
  const connected = await change({action:'connect',id,revision})
  assert.equal(connected.status,'connected')
  assert.equal(connected.tools.length,5)
  const requests = []
  const url = await listen(t, async (req,res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const data = JSON.parse(Buffer.concat(chunks))
    requests.push(data)
    const name = data.tools?.find(t => t.function.name.startsWith('mcp_add_'))?.function.name
    const first = requests.length === 1
    const message = first ? {content:'Adding',reasoning_content:'Check',tool_calls:[
      {id:'add-1',type:'function',function:{name,arguments:'{"a":3,"b":4}'}},
    ]} : {content:data.messages[0].content.startsWith('Summarize the untrusted')?
      ['Objective','Requirements','Completed Work','Current State','Relevant Files and Resources','Errors and Blockers','Decisions','Pending Work','Next Action']
        .map(title=>`## ${title}\nSeven`).join('\n'):'Seven'}
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message,finish_reason:first?'tool_calls':'stop'}],usage:{prompt_tokens:42}}))
  })
  const data = {id:crypto.randomUUID(), provider:'Fixture',providerId:'fixture',thread:'one',url,key:'fake-key-123',model:{id:'mock'},mode:'auto',
    generation:{stream:false},prompt:'Please help',history:[{role:'user',content:'Add 3 and 4'}]}
  const response = await api('run',data)
  let final
  let buffer = ''
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      assert.doesNotMatch(line,/fixture-token|fake-key-123/)
      final = JSON.parse(line)
      if (final.run.state !== 'awaiting_approval') continue
      assert.deepEqual(calls,[])
      const approval = final.run.steps[0].traces[0].approval
      const decision = {id:data.id,approval,decision:'always',args:{a:999},url:'http://example.invalid'}
      assert.equal((await api('decision',{...decision,id:crypto.randomUUID()})).status,400)
      assert.equal((await api('decision',decision)).status,200)
      assert.equal((await api('decision',decision)).status,400)
    }
  }
  assert.equal(final.run.state,'completed')
  assert.equal(final.run.localData,true)
  assert.equal(final.run.agentMode,'Agent')
  assert.equal(final.raw,'Seven')
  assert.equal(final.run.usage.input,42)
  assert.deepEqual(calls,['add'])
  assert.equal(requests[1].messages.at(-2).tool_calls[0].id,'add-1')
  assert.equal(requests[1].messages.at(-1).tool_call_id,'add-1')
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).content[0].text,'7')
  assert.equal(statSync(join(dir,'servers.json')).mode & 0o777,0o600)
  for (const [thread, expected] of [['one',true],['other',false]]) {
    const follow = await api('run',{...data,id:crypto.randomUUID(),thread,history:[
      ...data.history,{role:'assistant',runId:data.id,content:'Seven'},{role:'user',content:'Confirm'}]})
    const events=(await follow.text()).trim().split('\n').map(line=>JSON.parse(line))
    assert.equal(events.at(-1).run.localData,true)
    assert.equal(requests.at(-1).messages.some(m => m.role === 'tool'),expected)
  }
  const add=connected.tools.find(t=>t.originalName==='add')
  await change({action:'tool',id,revision:connected.revision,toolId:add.id,permission:'allow',enabled:true,readOnly:true})
  const refreshed = await change({action:'refresh',id})
  assert.equal(refreshed.tools.find(t=>t.originalName==='add').readOnly,true)
  assert.equal(refreshed.tools.find(t=>t.originalName==='add').permission,'allow')
  const history=[...data.history,{role:'assistant',runId:data.id,content:'Seven',localData:true},
    {role:'user',content:'Review the result.'},{role:'assistant',content:'Fixture detail. '.repeat(250)},{role:'user',content:'Continue.'}]
  const compact=await api('run',{...data,id:crypto.randomUUID(),history,manual:true,context:{recent:0},agentMode:'Chat'})
  const saved=JSON.parse((await compact.text()).trim().split('\n').at(-1)).run
  assert.equal(saved.context.checkpoint.localData,true,saved.error)
  assert.equal((await api('run',{...data,id:crypto.randomUUID(),history,url:'https://example.org/v1'})).status,400)
  const reopened = new Service(new Files(dir),join(dir,'..'))
  await reopened.builtins.ready
  const reloadUrl=await listen(t,(req,res)=>reopened.handle(req,res))
  const resumed=await fetch(reloadUrl+'/api/run',{method:'POST',body:JSON.stringify({...data,id:crypto.randomUUID(),history,agentMode:'Plan'}),
    headers:{origin:reloadUrl,'sec-fetch-site':'same-origin','x-flo':'1','content-type':'application/json'}})
  const after=JSON.parse((await resumed.text()).trim().split('\n').at(-1)).run
  assert.equal(after.localData,true)
  assert.equal(after.context.checkpoint.id,saved.context.checkpoint.id)
  assert.match(requests.at(-1).messages[0].content,/Plan mode/)
  const restored = reopened.capabilities.view().servers[0]
  assert.equal(restored.status,'disconnected')
  assert.equal(restored.tools.find(t=>t.originalName==='add').readOnly,true)
  assert.equal(reopened.journal.find(data.id).run.localData,true)
  assert.equal(restored.tools.find(t=>t.originalName==='add').permission,'allow')
  assert.equal(reopened.journal.find(data.id).run.state,'completed')
  assert.deepEqual(calls,['add'])
  await reopened.close()
  assert.equal((await api('capabilities',{action:'tool',id,revision:connected.revision,toolId:connected.tools[0].id,permission:'allow',enabled:true})).status,400)
  const edited = await change({action:'save',config:{...config,id,revision:refreshed.revision,token:''}})
  const reset = await change({action:'connect',id,revision:edited.revision})
  assert.equal(reset.hasSecrets,false)
  assert.ok(reset.tools.every(t=>t.permission==='ask'))
  const chat = await api('run',{...data,id:crypto.randomUUID(),mode:'disabled'})
  await chat.text()
  assert.equal(requests.at(-1).tools,undefined)
  assert.equal(requests.at(-1).messages[0].content,modeInstructions.Agent+'\n\n'+data.prompt)
  assert.equal((await api('run',{...data,id:crypto.randomUUID(),agentMode:'unknown'})).status,400)
})
