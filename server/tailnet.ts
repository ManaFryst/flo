import { execFile, spawn } from 'node:child_process'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { check, PublicError } from './persistence.ts'

export type Peer = {id:string;name:string;dns:string;os:string;ips:string[];online:boolean}
export type Network = {version:string;status:string;connected:boolean;ready:boolean;tailnet:string;host:string;peers:Peer[]}

const commandTimeout = 3_000
const startupTimeout = 10_000
const conflictMessage = 'Tailscale Serve port is already in use or its configuration conflicts.'
const supportedVersion = '1.104.7'
const cli = '/usr/bin/tailscale'
const cliEnv = {PATH:'/usr/bin', LC_ALL:'C'}

function cliFailure(code: string | number | null | undefined, stderr: string, fallback: string) {
  if (code === 'ENOENT') return 'Tailscale is not installed.'
  if (code === 'EACCES' || code === 'EPERM'
    || /permission denied|access denied|serve config denied|403 forbidden|must be root, or be an operator/i.test(stderr)) {
    return 'Tailscale permission denied.'
  }
  if (/failed to connect to local tailscaled|connection refused|tailscaled.*no such file/i.test(stderr)) {
    return 'The Tailscale daemon is unavailable.'
  }
  return fallback
}

function json(args: string[], timeout = commandTimeout): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const failure = 'Could not read Tailscale.'
    try {
      execFile(cli, args, {env:cliEnv, timeout, maxBuffer:16 * 1024 * 1024, killSignal:'SIGKILL'}, (error, stdout, stderr) => {
        if (error) {
          reject(new PublicError(cliFailure(error.code, stderr, failure)))
          return
        }
        try { resolve(JSON.parse(stdout)) } catch { reject(new PublicError(failure)) }
      })
    } catch { reject(new PublicError(failure)) }
  })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function text(value: unknown) {
  return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) ? value : ''
}

function id(value: unknown) {
  const candidate = text(value)
  return /^\S{1,256}$/.test(candidate) ? candidate : ''
}

function ipAddress(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('%') && isIP(value) !== 0
}

function validPort(port: number) {
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid Tailscale Serve port.')
}

function target(gateway: number) {
  validPort(gateway)
  return `http://127.0.0.1:${gateway}`
}

// Child exit and tailscaled removing the foreground session are asynchronous.
// Do not release the listener to another process while it is still a target.
export async function released(gateway:number) {
  for(let i=0;i<10;i++) {
    const config=await json(['serve','status','--json'])
    if((config===null || record(config)) && !JSON.stringify(config).includes(`"${target(gateway)}"`)) return true
    await delay(100)
  }
  return false
}

async function readNetwork() {
  const network: Network = {
    version:'', status:'Could not read Tailscale.', connected:false, ready:false, tailnet:'', host:'', peers:[],
  }
  const raw = record(await json(['status','--json']).catch(error => {
    if (error instanceof PublicError) network.status = error.message
  }))
  if (!raw) return {network, supported:false, https:false}

  network.version = text(raw.Version).match(/^\d{1,3}\.\d{1,3}\.\d{1,3}\b/)?.[0] ?? ''
  const supported = raw.Version === supportedVersion
  if (raw.BackendState !== 'Running') {
    network.status = raw.BackendState === 'NeedsLogin' || raw.BackendState === 'NeedsMachineAuth'
      ? 'Tailscale authentication is required.' : 'Tailscale is disconnected.'
    return {network, supported, https:false}
  }

  const self = record(raw.Self)
  const selfId = id(self?.ID)
  network.tailnet = id(record(raw.CurrentTailnet)?.StableID)
  const dns = text(self?.DNSName).replace(/\.$/, '').toLowerCase()
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(dns)
    && dns.length <= 253 && !isIP(dns)) network.host = dns
  network.connected = !!(network.tailnet && selfId)
  network.status = network.connected ? 'Tailscale is connected.' : 'Tailscale device identity is unavailable.'
  // The CLI would otherwise enter an interactive feature enablement flow.
  const https = !!network.host && Object.hasOwn(record(self?.CapMap) ?? {}, 'https')
    && Array.isArray(raw.CertDomains) && raw.CertDomains.includes(dns)
  for (const value of Object.values(record(raw.Peer) ?? {})) {
    const peer = record(value)
    if (!peer || !id(peer.ID) || peer.ID === selfId) continue
    network.peers.push({
      id:id(peer.ID), name:text(peer.HostName), dns:text(peer.DNSName).replace(/\.$/, ''),
      os:text(peer.OS), ips:Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs.filter(ipAddress) : [],
      online:peer.Online === true,
    })
  }
  return {network, supported, https}
}

type Mapping = 'free' | 'active' | 'conflict'

function mapping(value: unknown, port: number, dns: string, gateway?: number): Mapping {
  if (value === null) return 'free'
  const hostPort = `${dns}:${port}`
  const isOnPort = (key: string) => Number(key.slice(key.lastIndexOf(':') + 1)) === port
  const pending: {value:unknown;depth:number}[] = [{value, depth:0}]
  let active = false
  while (pending.length) {
    const {value, depth} = pending.pop()!
    const config = record(value)
    if (!config) return 'conflict'
    const {TCP = {}, Web = {}, AllowFunnel = {}, Foreground = {}} = config
    const tcp = record(TCP)
    const web = record(Web)
    const funnel = record(AllowFunnel)
    const foreground = record(Foreground)
    if (!tcp || !web || !funnel || !foreground) return 'conflict'
    if (Object.entries(funnel).some(([key, enabled]) => isOnPort(key) && enabled !== false)) return 'conflict'
    const tcpPorts = Object.keys(tcp).filter(key => Number(key) === port)
    const webHosts = Object.keys(web).filter(isOnPort)
    if (tcpPorts.length || webHosts.length) {
      // v1.104.7 stores the live session in Foreground[sessionID], with the
      // HTTPS listener and the root web proxy together in that session.
      const listener = record(tcp[port])
      const handlers = record(record(web[hostPort])?.Handlers)
      const root = record(handlers?.['/'])
      if (active || depth !== 1 || !gateway || tcpPorts.length !== 1 || webHosts.length !== 1
        || listener?.HTTPS !== true || Object.keys(listener).length !== 1
        || !handlers || Object.keys(handlers).length !== 1
        || root?.Proxy !== target(gateway) || Object.keys(root).length !== 1) return 'conflict'
      active = true
    }
    for (const value of Object.values(foreground)) pending.push({value, depth:depth + 1})
  }
  return active ? 'active' : 'free'
}

async function readMapping(port: number, dns: string, gateway?: number, timeout?: number) {
  return mapping(await json(['serve','status','--json'], timeout), port, dns, gateway)
}

export async function inspect(port: number, gateway?: number): Promise<Network> {
  validPort(port)
  if (gateway !== undefined) validPort(gateway)
  const {network, supported, https} = await readNetwork()
  if (!network.connected) return network
  if (!supported) {
    network.status = 'This Tailscale version is not supported for Serve.'
    return network
  }
  if (!https) {
    network.status = 'Tailscale HTTPS is unavailable.'
    return network
  }
  const state = await readMapping(port, network.host, gateway).catch(error => {
    network.status = error instanceof PublicError ? error.message : 'Could not read Tailscale Serve status.'
  })
  network.ready = state === (gateway === undefined ? 'free' : 'active')
  if (state === 'conflict') network.status = conflictMessage
  if (state === 'active') network.status = 'Tailscale Serve is running.'
  if (state === 'free') network.status = gateway === undefined ? 'Tailscale Serve is available.' : 'Tailscale Serve is not running.'
  return network
}

export async function identify(ip: string, network: Network): Promise<string> {
  const message = 'Could not verify the Tailscale peer.'
  check(network.connected && ipAddress(ip), message)
  const peers = network.peers.filter(peer => peer.ips.includes(ip))
  check(peers.length === 1 && id(peers[0].id), message)
  const who = record(await json(['whois','--json',ip]).catch(() => undefined))
  const node = record(who?.Node)
  check(node?.StableID === peers[0].id && Array.isArray(node.Addresses)
    && node.Addresses.includes(`${ip}/${isIP(ip)===4?32:128}`), message)
  return peers[0].id
}

export async function serve(port: number, gateway: number, exited: () => void): Promise<() => Promise<void>> {
  validPort(port)
  validPort(gateway)
  const {network, supported, https} = await readNetwork()
  check(network.connected, network.status)
  check(supported, 'This Tailscale version is not supported for Serve.')
  check(https, 'Tailscale HTTPS is unavailable.')
  check(await readMapping(port, network.host) === 'free', conflictMessage)

  const child = (() => {
    try {
      // Only set a parent-death signal. No UID, group or capability changes.
      return spawn('/usr/bin/setpriv', ['--pdeathsig','KILL',cli,'serve',`--https=${port}`,target(gateway)], {
        env:cliEnv, stdio:['ignore','pipe','pipe'],
      })
    } catch { throw new PublicError('Could not start Tailscale Serve.') }
  })()
  let confirmed = false
  let ended = false
  let announced = false
  let failure = 'Tailscale Serve did not start.'
  let stopPromise: Promise<void> | undefined
  const done = new Promise<void>(resolve => {
    const finish = () => {
      if (ended) return
      ended = true
      resolve()
      if (confirmed && !stopPromise) exited()
    }
    child.once('close', finish)
    child.on('error', error => {
      if (child.pid) return
      failure = (error as NodeJS.ErrnoException).code==='ENOENT'
        ? 'Serve requires /usr/bin/setpriv from util-linux.' : 'Could not launch Tailscale Serve.'
      finish()
    })
  })

  // The CLI prints this after SetServeConfig succeeds. Verify the JSON too:
  // the marker alone does not prove that the active mapping is safe.
  const marker = 'Press Ctrl+C to exit.'
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (announced) return
    stdout += chunk
    announced = stdout.includes(marker)
    stdout = stdout.slice(-(marker.length - 1))
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-1024)
    failure = cliFailure(undefined, stderr, failure)
  })

  const stop = () => stopPromise ??= (async () => {
    if (ended) return
    child.kill('SIGINT')
    await Promise.race([done, delay(1_000, undefined, {ref:false})])
    if (ended) return
    child.kill('SIGKILL')
    await Promise.race([done, delay(1_000, undefined, {ref:false})])
    check(ended, 'Could not stop the Tailscale Serve process.')
  })()

  try {
    const deadline = performance.now() + startupTimeout
    while (!ended && performance.now() < deadline) {
      if (announced) {
        const timeout = Math.max(1, Math.min(commandTimeout, Math.floor(deadline - performance.now())))
        const state = await readMapping(port, network.host, gateway, timeout)
        check(state !== 'conflict', 'Tailscale Serve configuration conflicts.')
        if (state === 'active' && !ended && performance.now() < deadline) {
          confirmed = true
          return stop
        }
      }
      await Promise.race([done, delay(100, undefined, {ref:false})])
    }
    throw new PublicError(failure)
  } catch (error) {
    await stop()
    throw error
  }
}
