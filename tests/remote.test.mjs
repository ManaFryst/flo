import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Files } from '../server/persistence.ts'
import { Service } from '../server/service.ts'
import { Remote, rootConnection, trustedProxy } from '../server/remote.ts'
import { Access, sessionToken } from '../server/remoteAccess.ts'

const peer={id:'test-node',name:'Phone',dns:'phone.example.org',os:'Android',ips:['192.0.2.11'],online:true}
const network=()=>({tailnet:'fixture-net',host:'flo.example.org',ready:true,connected:true,
  version:'fixture',status:'Fixture',peers:[structuredClone(peer)]})
const origin='https://flo.example.org:8443'
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'flo-access-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const files=new Files(join(home,'state'))
  const a=new Access(files)
  const net=network()
  return {home,files,a,net}
}
test('stable approvals survive renames, not replacement, removal, address reuse or tailnet changes',t=>{
  const {a,net,files}=fixture(t)
  assert.equal(a.state.enabled,false)
  a.save({enabled:true,tailnet:net.tailnet})
  a.device(net,peer.id,true)
  net.peers[0].name='New name'
  net.peers[0].ips=['192.0.2.20']
  assert.ok(new Access(files).grant(net,peer.id))
  assert.equal(a.grant({...net,tailnet:'other'},peer.id),undefined)
  net.peers[0].id='replacement'
  assert.equal(a.grant(net,'replacement'),undefined)
  a.reconcile(net)
  assert.equal(a.state.devices.length,0)
})
test('pairing codes expire and burn after five attempts; cookies are hashed, peer bound and revocable',t=>{
  const {a,net,files}=fixture(t)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  a.save({enabled:true,tailnet:net.tailnet})
  a.device(net,peer.id,true)
  const expired=a.issue(net,peer.id)
  now+=301000
  assert.throws(()=>a.pair(net,peer.id,expired))
  const locked=a.issue(net,peer.id)
  for(let i=0;i<5;i++)assert.throws(()=>a.pair(net,peer.id,'wrong'))
  assert.throws(()=>a.pair(net,peer.id,locked))
  const code=a.issue(net,peer.id)
  const token=a.pair(net,peer.id,code)
  assert.throws(()=>a.pair(net,peer.id,code))
  assert.equal(readFileSync(join(files.directory,'remote.json'),'utf8').includes(token),false)
  assert.equal(a.valid(net,peer.id,token),true)
  assert.equal(a.valid(net,'other',token),false)
  assert.equal(a.valid({...net,connected:false},peer.id,token),false)
  assert.equal(sessionToken(`__Host-flo=${token}; __Host-flo=${token}`),'')
  a.revoke(peer.id)
  assert.equal(a.valid(net,peer.id,token),false)
})

async function gateway(t) {
  const {home,files,net}=fixture(t)
  const service=new Service(files,home)
  await service.builtins.ready
  let gatewayPort, trusted=true
  const adapter={
    inspect:async()=>net,
    serve:async(port,internal)=>{gatewayPort=internal;return async()=>{}},
    released:async()=>true,
    identify:async ip=>net.peers.find(p=>p.ips.includes(ip))?.id,
    trustedProxy:async socket=>trusted || await trustedProxy(socket),
    asset:async()=>Buffer.from('<head></head>/assets/app.js'),
  }
  const remote=service.remote=new Remote(service,files,adapter)
  t.after(()=>service.close())
  let view=await remote.admin()
  const admin=async data=>view=await remote.admin({revision:view.revision,...data})
  assert.equal(view.url,undefined)
  await admin({action:'enable',port:8443})
  function send(path,data,headers={}) {
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:gatewayPort,path,method:data?'POST':'GET',agent:false,headers:{
        host:'flo.example.org:8443','x-forwarded-host':'flo.example.org:8443','x-forwarded-for':peer.ips[0],
        'x-forwarded-proto':'https','sec-fetch-site':'same-origin','x-flo':'1',origin,
        'content-type':'application/json',...headers,
      }},res=>{
        let text=''
        res.on('data',c=>text+=c)
        res.on('end',()=>resolve({status:res.statusCode,text,cookie:res.headers['set-cookie']?.[0]}))
        res.on('aborted',()=>resolve({status:'revoked',text}))
      })
      req.on('error',reject)
      req.end(Buffer.isBuffer(data)?data:data?JSON.stringify(data):undefined)
    })
  }
  async function pair() {
    await admin({action:'device',id:peer.id,approved:true})
    const {code}=await admin({action:'code',id:peer.id})
    const result=await send('/api/pair',{code})
    assert.equal(result.status,200)
    assert.match(result.cookie,/Secure; HttpOnly; SameSite=Strict; Path=\//)
    return result.cookie.split(';')[0]
  }
  return {service,net,admin,send,pair,adapter,gatewayPort,untrust:()=>{trusted=false}}
}
test('paired uploads require a live session, isolate readers and reject forged model support',async t=>{
  const {pair,send,admin}=await gateway(t)
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008020000009091683600000009704859730000000100000001004f25c4d60000001749444154789c63fccb401a602151fda886510d434803006800013bf5a029020000000049454e44ae426082','hex')
  const cookie=await pair()
  assert.equal((await send('/api/media',png)).status,401)
  const upload=await send('/api/media',png,{cookie,'content-type':'image/png'})
  assert.equal(upload.status,200)
  const ref=JSON.parse(upload.text),path='/api/media/'+ref.hash
  assert.equal((await send(path,null,{cookie})).status,200)
  const {code}=await admin({action:'code',id:peer.id})
  const second=(await send('/api/pair',{code})).cookie.split(';')[0]
  assert.equal((await send(path,null,{cookie:second})).status,404)
  await admin({action:'share',provider:{id:'p',name:'Fixture',url:'http://127.0.0.1:1/v1',model:'m',enabled:true,models:[]},key:''})
  const run=()=>send('/api/run',{id:crypto.randomUUID(),providerId:'p',model:{id:'m',image:true},thread:'t',mode:'disabled',
    generation:{stream:false},prompt:'',history:[{role:'user',content:'Test',media:[ref]}]},{cookie})
  assert.equal((await run()).status,403)
  let received
  const model=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    received=JSON.parse(Buffer.concat(chunks))
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'Received'}}]}))
  })
  model.listen(0,'127.0.0.1')
  await once(model,'listening')
  t.after(()=>{model.closeAllConnections();model.close()})
  await admin({action:'share',provider:{id:'p',name:'Fixture',url:`http://127.0.0.1:${model.address().port}/v1`,
    model:'m',enabled:true,models:[{id:'m',image:true}]},key:''})
  const result=await run()
  assert.equal(result.status,200)
  assert.match(received.messages.at(-1).content[0].image_url.url,/^data:image\/png;base64,/)
  assert.ok(!result.text.includes('base64,'))
  await admin({action:'revoke',id:peer.id})
  assert.equal((await send(path,null,{cookie})).status,401)
})

test('only an unambiguous live root-owned reverse loopback tuple passes',()=>{
  const row='4: 0100007F:1F90 0100007F:20FB 01 00000000:00000000 00:00000000 00000000 0 0 12345'
  assert.equal(rootConnection(row,8080,8443),true)
  assert.equal(rootConnection(row,8443,8080),false)
  for(const invalid of ['',row+'\n'+row,row.replace(' 0 0 ',' 1000 0 '),row.replace(' 01 ',' 06 '),
    row.replace('12345','0'),row.replace('0100007F','00000000')]) assert.equal(rootConnection(invalid,8080,8443),false)
})
test('gateway refuses direct TCP clients, forged identity, ambiguous forwarding and cross-origin requests',async t=>{
  const {send,pair,untrust,net}=await gateway(t)
  assert.equal((await send('/',null,{'tailscale-user-login':'fixture'})).status,403)
  const cookie=await pair()
  assert.match((await send('/',null,{cookie})).text,/paired/)
  for(const headers of [
    {host:'wrong.example.org'}, {'x-forwarded-host':'other.example.org'}, {'x-forwarded-proto':'http'},
    {'x-forwarded-for':'192.0.2.11, 192.0.2.12'}, {'x-forwarded-for':'192.0.2.12','tailscale-user-login':'fixture'},
    {origin:'null'},{origin:'https://other.example.org'},{'sec-fetch-site':'cross-site'},{forwarded:'for=unknown'},
  ]) assert.equal((await send('/api/providers',null,{cookie,...headers})).status,403)
  net.connected=false
  assert.equal((await send('/api/providers',null,{cookie})).status,403)
  net.connected=true
  assert.equal((await send('/api/providers')).status,401)
  if(process.getuid?.()===0) return // root is inside the TCP trust boundary
  untrust()
  assert.equal((await send('/api/providers',null,{cookie})).status,403)
  assert.equal((await send('/')).status,403)
  assert.equal((await send('/api/pair',{code:'00000000'})).status,403)
})
test('loopback listener remains reserved but rejects traffic until Serve removal is confirmed',async t=>{
  const {adapter,gatewayPort,service}=await gateway(t)
  assert.equal(service.remote.server.address().address,'127.0.0.1')
  assert.ok(gatewayPort>0)
  adapter.released=async()=>false
  await assert.rejects(service.remote.stop(),/cleanup/)
  assert.equal(service.remote.server.address().port,gatewayPort)
  assert.equal(service.remote.origin,'')
  adapter.released=async()=>true
  await service.remote.stop()
  assert.equal(service.remote.server,undefined)
})
test('no administrative forwarding, credential exposure, arbitrary provider selection or stale sessions',async t=>{
  const {send,pair,admin}=await gateway(t)
  const cookie=await pair()
  for(const name of ['remote','discover','builtins','capabilities','admin','files','decision','stop','skills']) {
    assert.equal((await send('/api/'+name,{action:'save'},{cookie})).status,403)
  }
  assert.equal((await send('/api/skills',null,{cookie})).status,403)
  await admin({action:'share',provider:{id:'p',name:'Fixture',url:'http://127.0.0.1:8000/v1',model:'sample',enabled:true,models:[]},key:'synthetic-only'})
  const result=await send('/api/providers',null,{cookie})
  assert.equal(result.status,200)
  assert.doesNotMatch(result.text,/synthetic-only|127\.0\.0\.1/)
  assert.equal((await send('/api/run',{providerId:'p',model:{id:'unshared'}},{cookie})).status,403)
  assert.equal((await send('/api/run',{providerId:'p',url:'https://example.org',model:{id:'sample'}},{cookie})).status,403)
  await admin({action:'revoke',id:peer.id})
  assert.equal((await send('/api/providers',null,{cookie})).status,401)
  await admin({action:'disable'})
})

test('paired skill calls enforce review, reject forged drafting and do not replay disabled content', {timeout:15000}, async t=>{
  const {service,send,pair,admin}=await gateway(t)
  const root=join(service.journal.files.directory,'skills')
  const put=(name,text)=>{
    mkdirSync(join(root,name),{recursive:true})
    writeFileSync(join(root,name,'SKILL.md'),`---\nname: ${name}\ndescription: Synthetic skill\n---\n${text}\n`)
  }
  put('approved','APPROVED-SYNTHETIC-CONTENT')
  put('pending','PENDING-SYNTHETIC-CONTENT')
  put('changed','ORIGINAL-SYNTHETIC-CONTENT')
  const local=createServer((req,res)=>service.handle(req,res)).listen(0,'127.0.0.1')
  await once(local,'listening')
  t.after(()=>{local.closeAllConnections();local.close()})
  const origin=`http://127.0.0.1:${local.address().port}`
  const api=async data=>{
    const response=await fetch(origin+'/api/skills',{method:data?'POST':'GET',
      headers:{origin,'sec-fetch-site':'same-origin','x-flo':'1','content-type':'application/json'},
      body:data?JSON.stringify(data):undefined})
    assert.equal(response.status,200,await response.clone().text())
    return response.json()
  }
  let approved=(await api()).find(x=>x.name==='approved')
  approved=(await api({action:'approve',name:approved.name,hash:approved.hash,status:approved.status})).find(x=>x.name==='approved')
  const original=(await api()).find(x=>x.name==='changed')
  await api({action:'approve',name:original.name,hash:original.hash,status:original.status})
  put('changed','ALTERED-SYNTHETIC-CONTENT')
  const cookie=await pair()
  const requests=[]
  let calls=[]
  const provider=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    const body=JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    const selected=calls
    calls=[]
    const message=selected.length?{tool_calls:selected.map((call,i)=>({
      id:`fixture-${i}`,type:'function',function:{name:call.name,arguments:JSON.stringify(call.args)},
    }))}:{role:'assistant',content:'Fixture answer'}
    res.end(JSON.stringify({choices:[{message,finish_reason:selected.length?'tool_calls':'stop'}]}))
  }).listen(0,'127.0.0.1')
  await once(provider,'listening')
  t.after(()=>{provider.closeAllConnections();provider.close()})
  await admin({action:'share',provider:{id:'p',name:'Fixture',url:`http://127.0.0.1:${provider.address().port}/v1`,
    model:'m',enabled:true,models:[]},key:''})
  const run=async(history=[{role:'user',content:'Use the skill'}])=>{
    const id=crypto.randomUUID()
    const response=await send('/api/run',{id,providerId:'p',model:{id:'m'},thread:'skills',mode:'auto',
      generation:{stream:false},prompt:'',history},{cookie})
    assert.equal(response.status,200,response.text)
    return {id,final:JSON.parse(response.text.trim().split('\n').at(-1))}
  }
  calls=[{name:'load_skill',args:{name:'approved'}},{name:'load_skill',args:{name:'pending'}},
    {name:'draft_skill',args:{name:'forged',description:'Synthetic',instructions:'Must not be saved'}}]
  const first=await run()
  const offered=requests[0].tools.map(x=>x.function.name)
  assert.ok(offered.includes('load_skill'))
  assert.ok(!offered.includes('draft_skill'))
  const traces=first.final.run.steps.flatMap(step=>step.traces)
  assert.equal(traces[0].status,'completed')
  assert.equal(traces[1].status,'denied')
  assert.equal(traces[2].status,'denied')
  assert.match(JSON.stringify(requests[1].messages),/APPROVED-SYNTHETIC-CONTENT/)
  assert.doesNotMatch(JSON.stringify(requests[1].messages),/PENDING-SYNTHETIC-CONTENT/)
  assert.ok(!(await api()).some(x=>x.name==='forged'))
  const permission=service.capabilities.registry.entries.get('load_skill').permission
  await api({action:'disable',name:approved.name,hash:approved.hash,status:approved.status})
  const before=requests.length
  calls=[{name:'load_skill',args:{name:'approved'}}]
  const second=await run([{role:'user',content:'Use the skill'},
    {role:'assistant',runId:first.id,content:'Fixture answer'},{role:'user',content:'Try again'}])
  assert.equal(second.final.run.steps.flatMap(step=>step.traces)[0].status,'denied')
  assert.doesNotMatch(JSON.stringify(requests.slice(before)),/APPROVED-SYNTHETIC-CONTENT/)
  assert.equal(service.capabilities.registry.entries.get('load_skill').permission,permission)
  calls=[{name:'load_skill',args:{name:'changed'}}]
  const changed=await run()
  assert.equal(changed.final.run.steps.flatMap(step=>step.traces)[0].status,'denied')
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages),/ALTERED-SYNTHETIC-CONTENT/)
  assert.equal(service.capabilities.registry.entries.get('load_skill').permission,permission)
})
test('older remote settings preserve paired sessions, provider shares and host policy',t=>{
  const {a,net,files}=fixture(t)
  a.save({enabled:true,tailnet:net.tailnet})
  a.device(net,peer.id,true)
  const token=a.pair(net,peer.id,a.issue(net,peer.id))
  a.share({id:'p',name:'Fixture',url:'http://127.0.0.1:8080/v1',model:'m',models:[],enabled:true},'')
  const saved=files.read('remote')
  for(const extra of [{},{allowedModes:['Chat']}]) {
    files.save('remote',{...saved,...extra})
    const restored=new Access(files)
    assert.deepEqual(restored.state,saved)
    assert.ok(restored.valid(net,peer.id,token))
    assert.equal(restored.request({providerId:'p',model:{id:'m'},thread:'t',history:[],prompt:'',generation:{stream:true}}).model.id,'m')
  }
})
test('restart restores paired sessions; sign-out and disable invalidate them across restarts',async t=>{
  const {send,pair,admin,service}=await gateway(t)
  const cookie=await pair()
  await service.remote.stop()
  await service.remote.restore()
  assert.equal((await send('/api/providers',null,{cookie})).status,200)
  const logout=await send('/api/logout',{},{cookie})
  assert.match(logout.cookie,/Max-Age=0/)
  assert.equal((await send('/api/providers',null,{cookie})).status,401)
  const replacement=await pair()
  await admin({action:'disable'})
  await admin({action:'enable',port:8443})
  assert.equal((await send('/api/providers',null,{cookie:replacement})).status,401)
})

test('failed identity checks and lost connections prevent inference without replay',async t=>{
  const {service}=await gateway(t)
  const id=crypto.randomUUID()
  const res=new (await import('node:events')).EventEmitter()
  const events=[]
  Object.assign(res,{setHeader(){},end(){},write(line){events.push(JSON.parse(line))}})
  const data={id,provider:'Fixture',providerId:'p',model:{id:'m'},url:'http://127.0.0.1:1/v1',
    key:'',thread:'test',mode:'disabled',generation:{stream:true},prompt:'',history:[{role:'user',content:'Test'}]}
  const running=service.remoteRun(data,res,'fixture',()=>new Promise(()=>{}))
  res.emit('close')
  await running
  assert.equal(events.at(-1).run.state,'cancelled')
  assert.equal(events.at(-1).run.iterations,0)
  await assert.rejects(service.remoteRun(data,res,'fixture',async()=>{}),/previously used/)
  await service.remoteRun({...data,id:crypto.randomUUID()},res,'fixture',async()=>{throw new Error()})
  assert.equal(events.at(-1).run.iterations,0)
  assert.equal(events.at(-1).run.state,'failed')
})
test('device revocation ends a live host stream; remote tools exclude execution and MCP',async t=>{
  const {send,pair,admin,service}=await gateway(t)
  const cookie=await pair()
  const provider=createServer(async(req,res)=>{
    const chunks=[]
    for await(const c of req) chunks.push(c)
    const body=JSON.parse(Buffer.concat(chunks))
    assert.ok(body.tools.some(x=>x.function.name==='read_file'))
    assert.ok(body.tools.every(x=>!/^exec_|^mcp_/.test(x.function.name)))
    assert.equal(req.headers.authorization,'Bearer fixture-only')
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.write('data: {"choices":[{"delta":{"content":"Running"}}]}\n\n')
    provider.emit('started')
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  t.after(()=>{provider.closeAllConnections();provider.close()})
  await admin({action:'share',provider:{id:'p',name:'Fixture',url:`http://127.0.0.1:${provider.address().port}/v1`,model:'m',enabled:true,models:[]},key:'fixture-only'})
  const started=once(provider,'started',{signal:AbortSignal.timeout(5000)})
  const response=send('/api/run',{id:crypto.randomUUID(),providerId:'p',model:{id:'m'},thread:'t',mode:'auto',generation:{stream:true},prompt:'',history:[{role:'user',content:'Test'}]},{cookie})
  await started
  const active=service.current
  assert.equal(active.signal.aborted,false)
  await admin({action:'device',id:peer.id,approved:false})
  assert.equal((await response).status,'revoked')
  assert.equal(active.signal.aborted,true)
  await service.active
  assert.equal(active.run.state,'cancelled')
})

test('paired filesystem policy is limited to the primary workspace and denies protected metadata',async t=>{
  const {home,files}=fixture(t)
  const service=new Service(files,home)
  t.after(()=>service.close())
  const b=service.builtins
  await b.ready
  mkdirSync(join(home,'extra'))
  await b.change({revision:b.view().revision,action:'scopes',scopes:[{path:join(home,'extra'),mode:'full',enabled:true}]})
  const session=b.session([],'http://127.0.0.1',30,false,true)
  const plan=(path)=>session.prepare(service.capabilities.registry.entries.get('file_info'),{path},AbortSignal.timeout(5000),{},()=>{},{})
  await plan('.')
  await assert.rejects(plan('~/extra'),/denied/)
  await assert.rejects(plan('.env'),/denied/)
  await session.finish()
})
