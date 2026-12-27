import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { identify, inspect, released, serve } from '../server/tailnet.ts'

const host = 'desk.mesh.example'
const port = 8443
const gateway = 32123
const target = `http://127.0.0.1:${gateway}`
const hostPort = `${host}:${port}`
const peerIP = '100.64.0.12'
const peerID = 'stable-peer'
const status = {
  Version:'1.104.7', BackendState:'Running', CurrentTailnet:{StableID:'stable-tailnet', Name:'unused'},
  Self:{ID:'stable-self', DNSName:`${host}.`, CapMap:{https:null}},
  CertDomains:[host],
  Peer:{'nodekey:fixture':{
    ID:peerID, NodeID:1234, HostName:'tablet', DNSName:'tablet.mesh.example.', OS:'linux',
    TailscaleIPs:[peerIP, 'fd7a:115c:a1e0::12', '100.64.0.13/32'], Online:true,
  }},
}

const route = {
  TCP:{[port]:{HTTPS:true}},
  Web:{[hostPort]:{Handlers:{'/':{Proxy:target}}}},
}
const foreground = {Foreground:{session:route}}
const cliEnv = {PATH:'/usr/bin', LC_ALL:'C'}

function fixture(t, run, start) {
  const commands = []
  const launches = []
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, '/usr/bin/tailscale')
    assert.deepEqual(options.env, cliEnv)
    assert.equal(options.killSignal, 'SIGKILL')
    commands.push(args)
    const output = run(args)
    queueMicrotask(() => {
      if (output instanceof Error) callback(output, '', output.stderr ?? '')
      else callback(null, JSON.stringify(output), '')
    })
  })
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    assert.equal(file, '/usr/bin/setpriv')
    assert.deepEqual(options.env, cliEnv)
    launches.push(args)
    assert.ok(start, 'A read-only operation attempted to launch Serve.')
    return start()
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return {commands, launches}
}

function fakeChild() {
  const child = new EventEmitter()
  child.pid = 1000
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.signals = []
  child.kill = signal => {
    child.signals.push(signal)
    queueMicrotask(() => child.emit('close', null, signal))
  }
  return child
}

test('reports HTTPS availability and parses stable identity fields from status', async t => {
  const unrelated = {
    TCP:{443:{HTTPS:true}}, AllowFunnel:{[`${host}:443`]:true},
    Services:{'svc:fixture':{TCP:{[port]:{HTTPS:true}}}},
  }
  const {commands} = fixture(t, ([command]) => command === 'status' ? status : unrelated)
  const network = await inspect(port)
  assert.deepEqual(network, {
    version:'1.104.7', status:'Tailscale Serve is available.', connected:true, ready:true,
    tailnet:'stable-tailnet', host,
    peers:[{id:peerID, name:'tablet', dns:'tablet.mesh.example', os:'linux', ips:[peerIP, 'fd7a:115c:a1e0::12'], online:true}],
  })
  assert.deepEqual(commands, [['status','--json'], ['serve','status','--json']])
})

test('reports safe, distinct unavailable states and refuses unsupported versions', async t => {
  const missing = Object.assign(new Error('private details'), {code:'ENOENT'})
  const unavailable = Object.assign(new Error('private details'), {stderr:'failed to connect to local tailscaled'})
  const denied = Object.assign(new Error('private details'), {stderr:'403 Forbidden: serve config denied'})
  let response
  const {commands} = fixture(t, () => response)
  for (const [value, message] of [
    [missing, /not installed/],
    [unavailable, /daemon is unavailable/],
    [denied, /permission denied/],
    [{...status, BackendState:'NeedsLogin', AuthURL:'private details'}, /authentication is required/],
    [{...status, BackendState:'NeedsMachineAuth'}, /authentication is required/],
    [{...status, BackendState:'Stopped'}, /disconnected/],
    [{...status, Version:'1.104.8'}, /not supported/],
    [{...status, Self:{...status.Self, CapMap:{}}}, /HTTPS is unavailable/],
  ]) {
    response = value
    const network = await inspect(port)
    assert.equal(network.ready, false)
    assert.match(network.status, message)
    assert.doesNotMatch(network.status, /private details/)
  }
  assert.ok(commands.every(([command]) => command === 'status'))
})

test('verifies only the exact foreground HTTPS mapping and detects port conflicts', async t => {
  let config = null
  fixture(t, ([command]) => command === 'status' ? status : config)
  assert.equal((await inspect(port)).ready, true)
  assert.equal((await inspect(port, gateway)).ready, false)
  config = foreground
  assert.equal((await inspect(port, gateway)).ready, true)
  assert.equal((await inspect(port)).ready, false)
  for (const conflict of [
    route,
    {TCP:{[port]:{TCPForward:'127.0.0.1:8080'}}},
    {Web:{[hostPort]:route.Web[hostPort]}},
    {Foreground:{first:route, second:route}},
    {Foreground:{first:{Foreground:{nested:route}}}},
    {...foreground, AllowFunnel:{[hostPort]:true}},
    {...foreground, Foreground:{...foreground.Foreground, other:{Foreground:{nested:{AllowFunnel:{[hostPort]:true}}}}}},
    {Foreground:{session:{...route, Web:{[hostPort]:{Handlers:{
      '/':{Proxy:target}, '/extra':{Text:'collision'},
    }}}}}},
  ]) {
    config = conflict
    assert.equal((await inspect(port, gateway)).ready, false)
    assert.equal((await inspect(port)).ready, false)
  }
  config = foreground
  assert.equal((await inspect(port, gateway+1)).ready, false)
  await assert.rejects(serve(port,'http://example.org',assert.fail),/Invalid/)
})

test('waits for the exact TCP target to disappear without modifying other routes',async t=>{
  let reads=0
  const {commands}=fixture(t,()=>++reads===1?foreground:{Web:{other:{Handlers:{'/':{Proxy:'http://127.0.0.1:3000'}}}}})
  assert.equal(await released(gateway),true)
  assert.deepEqual(commands,Array(2).fill(['serve','status','--json']))
})

test('requires a unique exact peer IP and its matching WhoIs Node.StableID', async t => {
  let who = {Node:{ID:1234, StableID:peerID, Addresses:[`${peerIP}/32`]}}
  const {commands} = fixture(t, ([command]) => command === 'status' ? status : command === 'whois' ? who : {})
  const network = await inspect(port)
  assert.equal(await identify(peerIP, network), peerID)
  assert.deepEqual(commands.at(-1), ['whois','--json',peerIP])
  who.Node.Addresses = ['100.64.0.13/32']
  await assert.rejects(identify(peerIP, network), /Could not verify/)
  who = {Node:{ID:peerID, StableID:'different-peer', Addresses:[`${peerIP}/32`]}}
  await assert.rejects(identify(peerIP, network), /Could not verify/)
  const count = commands.length
  await assert.rejects(identify(`${peerIP}:123`, network), /Could not verify/)
  await assert.rejects(identify('100.64.0.1', network), /Could not verify/)
  await assert.rejects(identify(peerIP, {...network, peers:[...network.peers, {...network.peers[0], id:'duplicate'}]}), /Could not verify/)
  assert.equal(commands.length, count)
})

test('launches only the foreground child, checks JSON and stops it idempotently', async t => {
  let config = {}
  const child = fakeChild()
  const {commands, launches} = fixture(t, ([command]) => command === 'status' ? status : config, () => {
    config = foreground
    child.stdout.write('Press Ctrl+C ')
    child.stdout.write('to exit.')
    return child
  })
  let exits = 0
  const stop = await serve(port, gateway, () => { exits++ })
  assert.deepEqual(launches, [['--pdeathsig','KILL','/usr/bin/tailscale','serve',`--https=${port}`,target]])
  assert.deepEqual(commands, [['status','--json'], ['serve','status','--json'], ['serve','status','--json']])
  await Promise.all([stop(), stop()])
  assert.deepEqual(child.signals, ['SIGINT'])
  assert.equal(exits, 0)
})

test('reports an unexpected confirmed child exit', async t => {
  let config = {}
  const child = fakeChild()
  fixture(t, ([command]) => command === 'status' ? status : config, () => {
    config = foreground
    child.stdout.write('Press Ctrl+C to exit.')
    return child
  })
  const listener = new EventEmitter()
  const exited = once(listener, 'exited')
  const stop = await serve(port, gateway, () => listener.emit('exited'))
  child.emit('close')
  await exited
  await stop()
  assert.deepEqual(child.signals, [])
})

test('rejects pre-existing listeners and cleans up a newly conflicting fake child', async t => {
  let config = foreground
  const child = fakeChild()
  const {launches} = fixture(t, ([command]) => command === 'status' ? status : config, () => {
    config = {...foreground, AllowFunnel:{[hostPort]:true}}
    child.stdout.write('Press Ctrl+C to exit.')
    return child
  })
  await assert.rejects(serve(port,gateway,assert.fail), /port is already in use/)
  assert.deepEqual(launches, [])
  config = {}
  await assert.rejects(serve(port,gateway,assert.fail), /configuration conflicts/)
  assert.deepEqual(child.signals, ['SIGINT'])
})

test('stops a fake child that misses the startup deadline', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => {
    now += 11_000
    return now
  })
  const child = fakeChild()
  fixture(t, ([command]) => command === 'status' ? status : {}, () => child)
  await assert.rejects(serve(port,gateway,assert.fail), /did not start/)
  assert.deepEqual(child.signals, ['SIGINT'])
})
