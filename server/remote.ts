import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as listenTCP, isIP, type Socket, type Server } from 'node:net'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import type { RemoteView } from '../src/remoteTypes.ts'
import { check, PublicError, type Files } from './persistence.ts'
import { Access, cookie, sessionToken } from './remoteAccess.ts'
import { identify, inspect, released, serve } from './tailnet.ts'
import { body, type Service } from './service.ts'
import {agentModes,isAgentMode} from '../src/modes.ts'

// Linux reports the UID on the *connecting* socket, i.e. the reverse
// four-tuple. This trusts root-owned local clients, not a particular PID.
export function rootConnection(table:string,client:number,listener:number) {
  const endpoint=(port:number)=>`0100007F:${port.toString(16).toUpperCase().padStart(4,'0')}`
  const source=endpoint(client), destination=endpoint(listener)
  let matched=false
  for(const line of table.split('\n')) {
    if(!line.includes(source)) continue
    const fields=line.trim().split(/\s+/)
    if(fields[1]!==source || fields[2]!==destination) continue
    if(matched || fields[3]!=='01' || fields[7]!=='0' || !/^[1-9]\d*$/.test(fields[9]??'')) return false
    matched=true
  }
  return matched
}

export async function trustedProxy(socket:Socket) {
  const {localPort,remotePort}=socket
  if(!localPort || !remotePort || socket.localAddress!=='127.0.0.1' || socket.remoteAddress!=='127.0.0.1') return false
  const table=await readFile('/proc/self/net/tcp',{encoding:'utf8',signal:AbortSignal.timeout(1500)})
  return !socket.destroyed && socket.readyState==='open' && rootConnection(table,remotePort,localPort)
}

export function ingress(req:IncomingMessage,origin:string) {
  const headers=req.headersDistinct
  const one=(name:string)=>headers[name]?.length===1?headers[name]![0]:undefined
  const ip=one('x-forwarded-for')
  check(ip && isIP(ip) && !ip.includes('%') && one('host')===new URL(origin).host &&
    one('x-forwarded-host')===new URL(origin).host && one('x-forwarded-proto')==='https' &&
    !headers.forwarded && !headers['x-real-ip'] && !headers.upgrade && !headers['tailscale-funnel-request'])
  check(!headers.origin || one('origin')===origin)
  if(req.url?.startsWith('/api/')) {
    check(one('x-flo')==='1' && one('sec-fetch-site')==='same-origin' &&
      (req.method==='GET'||(req.method==='POST' && one('origin')===origin)))
  }
  return ip
}

const mime:Record<string,string>={'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.png':'image/png','.svg':'image/svg+xml'}
const backend={inspect,identify,serve,released,trustedProxy,asset:(path:string)=>readFile('dist'+path)}
type Watch={id:string;token:string;mode:typeof agentModes[number];stop:()=>void}

export class Remote {
  private service:Service
  private backend:typeof backend
  private access:Access
  private gateway?:number
  private server?:Server
  private clients=new Set<Socket>()
  private stopping?:Promise<void>
  private launching?:Promise<()=>Promise<void>>
  private shutdown?:()=>Promise<void>
  private streams=new Set<Watch>()
  private rates=new Map<string,{until:number;count:number}>()
  private origin=''
  private busy=false
  private generation=0
  private issue=''
  private closing=false
  constructor(service:Service,files:Files,adapter=backend) {
    this.service=service
    this.access=new Access(files)
    this.backend=adapter
  }
  private cancel(id?:string) {
    for (const watch of this.streams) if (!id || id===watch.id) watch.stop()
  }
  async stop() {
    if(this.stopping) return this.stopping
    this.stopping=this.teardown()
    try {await this.stopping} finally {this.stopping=undefined}
  }
  private async teardown() {
    this.generation++
    this.origin=''
    this.cancel()
    for(const socket of this.clients) socket.destroy()
    if(this.launching) this.shutdown=await this.launching.catch(()=>undefined)
    await this.shutdown?.()
    this.shutdown=undefined
    if(this.gateway && !await this.backend.released(this.gateway).catch(()=>false)) {
      this.issue='Could not confirm Serve cleanup. Gateway blocked. Check Tailscale and retry.'
      throw new PublicError(this.issue)
    }
    this.server?.close()
    this.server=this.gateway=undefined
  }
  async close() {
    this.closing=true
    try {await this.stop()} catch {this.server?.close()}
  }
  async restore() {
    if(!this.access.state.enabled) return
    this.busy=true
    try {await this.start(this.access.state.port)}
    catch(error) {this.issue=error instanceof PublicError?error.message:'Remote startup failed. Check prerequisites and restart.'}
    finally {this.busy=false}
  }
  private async start(port:number) {
    await this.stop()
    check(Number.isInteger(port) && port>=1024 && port<=65535,'Choose a port from 1024 to 65535.')
    const net=await this.backend.inspect(port)
    check(net.ready && net.connected && net.tailnet && net.host,net.status)
    check(net.tailnet===this.access.state.tailnet,'Tailnet changed. Disable and re-enable access to clear old grants.')
    check((await this.backend.asset('/index.html').catch(()=>Buffer.alloc(0))).includes('/assets/'),'Run npm run build before enabling remote access.')
    const epoch=this.generation
    const http=createServer({maxHeaderSize:16384,requestTimeout:15000,headersTimeout:10000},(req,res)=>{
      req.socket.setTimeout(15000)
      void this.handle(req,res).catch(()=>{
        if (!res.headersSent) res.writeHead(403).end()
        else res.destroy()
      })
    })
    http.maxRequestsPerSocket=100
    http.setTimeout(10000)
    const server=listenTCP({pauseOnConnect:true},socket=>{
      if(!this.origin || epoch!==this.generation) return socket.destroy()
      this.clients.add(socket)
      socket.once('close',()=>this.clients.delete(socket))
      socket.on('error',()=>socket.destroy())
      socket.setTimeout(2000,()=>socket.destroy())
      void this.backend.trustedProxy(socket).then(trusted=>{
        if(socket.destroyed || epoch!==this.generation) return socket.destroy()
        if(!trusted) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          socket.resume()
          return
        }
        socket.setTimeout(0)
        http.emit('connection',socket)
        socket.resume()
      }).catch(()=>socket.destroy())
    })
    server.maxConnections=32
    this.server=server
    try {
      check(!this.closing && epoch===this.generation)
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject)
        server.listen(0,'127.0.0.1',resolve)
      })
      const address=server.address()
      check(address && typeof address!=='string' && address.address==='127.0.0.1' && !this.closing && epoch===this.generation)
      this.gateway=address.port
      this.launching=this.backend.serve(port,address.port,()=>{
        if(epoch===this.generation) {
          this.issue='Serve stopped. Check Tailscale and restart remote access.'
          void this.stop().catch(()=>{})
        }
      })
      try {this.shutdown=await this.launching} finally {this.launching=undefined}
      check(epoch===this.generation && !this.closing,'Serve stopped.')
      this.origin=`https://${net.host}:${port}`
      this.issue=''
    } catch(error) {
      await this.stop()
      throw error
    }
  }
  async admin(data?:Record<string,any>):Promise<RemoteView> {
    check(!this.busy && !this.closing,'Remote configuration is busy.')
    this.busy=true
    try {
      const a=this.access
      let code:string|undefined
      if(data) {
        check(data.revision===a.state.revision,'Settings changed. Refresh devices.')
        const {action,id,port}=data
        if(action==='modes') {
          check(Array.isArray(data.allowedModes) && data.allowedModes.every(isAgentMode))
          a.save({allowedModes:agentModes.filter(mode=>data.allowedModes.includes(mode))})
          for(const watch of this.streams) if(!a.allowedModes.includes(watch.mode)) watch.stop()
        } else if(action==='disable') {
          this.cancel()
          try {a.disable()} finally {await this.stop()}
          this.issue=''
        } else if(action==='enable'||action==='restart') {
          check(Number.isInteger(port) && port>=1024 && port<=65535,'Invalid port.')
          check(action==='restart'?a.state.enabled:!a.state.enabled)
          await this.stop()
          const net=await this.backend.inspect(port)
          check(net.ready && net.tailnet,net.status)
          const changed=a.state.tailnet!==net.tailnet
          check(!changed||!a.state.enabled,'Disable remote access before changing tailnets.')
          a.save({port,tailnet:net.tailnet,enabled:true,...(changed?{devices:[],shares:[]}: {})})
          try {await this.start(port)}
          catch (error) {a.disable();throw error}
        } else if(action==='revoke'||(action==='device' && data.approved===false)) {
          check(typeof id==='string')
          this.cancel(id)
          a.revoke(id,action==='device')
        } else if(action==='unshare') {
          this.cancel()
          a.save({shares:a.state.shares.filter(x=>x.provider.id!==id)})
        } else {
          const net=await this.backend.inspect(a.state.port,this.gateway)
          check(net.connected && net.tailnet,net.status)
          if(!a.state.tailnet) a.save({tailnet:net.tailnet})
          check(net.tailnet===a.state.tailnet,'Tailnet changed. Re-enable remote access.')
          if(action==='share') {this.cancel();a.share(data.provider,data.key)}
          else if(action==='device' && data.approved===true) {this.cancel(id);a.device(net,id,true)}
          else if(action==='code') {check(this.origin);code=a.issue(net,id)}
          else throw new PublicError('Unknown remote action.')
        }
      }
      const net=await this.backend.inspect(a.state.port,this.gateway)
      a.reconcile(net)
      const {revision,port,enabled,devices,tailnet}=a.state
      const same=tailnet===net.tailnet
      const live=enabled && net.ready && same && this.origin===`https://${net.host}:${port}`
      if(!live) this.cancel()
      return {revision,port,enabled,allowedModes:a.allowedModes,version:net.version,connected:net.connected,code,
        status:this.issue || (tailnet && !same && net.connected?'Tailnet changed. Disable and re-enable to start fresh.':net.status),
        url:live?this.origin+'/':undefined,
        shared:a.providers().map(({id,name})=>({id,name})),
        peers:net.peers.map(p=>{
          const grant=same?devices.find(d=>d.id===p.id):undefined
          return {...p,approved:!!grant,last:grant?.last,sessions:grant?.sessions.filter(s=>s.expires>Date.now()).length??0}
        })}
    } finally {this.busy=false}
  }
  private async resolve(ip:string,epoch:number) {
    const net=await this.backend.inspect(this.access.state.port,this.gateway)
    check(net.ready && net.connected && this.origin===`https://${net.host}:${this.access.state.port}`)
    this.access.reconcile(net)
    const id=await this.backend.identify(ip,net)
    check(epoch===this.generation && this.access.grant(net,id))
    return {net,id}
  }
  private async handle(req:IncomingMessage,res:ServerResponse) {
    res.setHeader('Cache-Control','private, no-store')
    res.setHeader('X-Frame-Options','DENY')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'none'; object-src 'none'; connect-src 'self'")
    const epoch=this.generation
    check(this.origin)
    const ip=ingress(req,this.origin)
    const now=Date.now()
    for(const [key,item] of this.rates) if(item.until<=now)this.rates.delete(key)
    const bucket=this.rates.get(ip)??{until:now+60000,count:0}
    if(++bucket.count>180 || (!this.rates.has(ip)&&this.rates.size>=512)) return res.writeHead(429).end()
    this.rates.set(ip,bucket)
    const {id,net}=await this.resolve(ip,epoch)
    const a=this.access
    const token=sessionToken(req.headers.cookie)
    const paired=a.valid(net,id,token)
    const route=req.url??''
    if(req.method==='GET' && (route==='/' || /^\/assets\/[\w.-]+$/.test(route))) {
      const type=route==='/'?'text/html; charset=utf-8':mime[extname(route)]
      check(type)
      const bytes=await this.backend.asset(route==='/'?'/index.html':route)
      check(this.generation===epoch && a.grant(net,id))
      res.setHeader('Content-Type',type)
      return res.end(route==='/'?bytes.toString().replace('<head>',`<head><meta name="flo-remote" content="${paired?'paired':'pair'}">`):bytes)
    }
    res.setHeader('Content-Type','application/json')
    if(route==='/api/pair' && req.method==='POST') {
      const data=await body(req,1024)
      const current=await this.resolve(ip,epoch)
      check(current.id===id)
      const next=a.pair(current.net,id,data.code)
      res.setHeader('Set-Cookie',cookie(next))
      return res.end('{}')
    }
    if(!paired) return res.writeHead(401).end()
    a.seen(id)
    if(route==='/api/providers' && req.method==='GET') return res.end(JSON.stringify(a.providers()))
    const verify=async()=>{
      const current=await this.resolve(ip,epoch)
      check(current.id===id && a.valid(current.net,id,token) && !res.destroyed)
    }
    if(route==='/api/media'||route.startsWith('/api/media/')) return this.service.serveMedia(req,res,token,verify)
    check(req.method==='POST' && ['/api/run','/api/decision','/api/stop','/api/logout'].includes(route))
    const data=await body(req,route==='/api/run'?2_000_000:2048)
    await verify()
    if(route==='/api/logout') {
      a.logout(id,token)
      for (const watch of this.streams) if (watch.token===token) watch.stop()
      res.setHeader('Set-Cookie',cookie(''))
      return res.end('{}')
    }
    if(route!=='/api/run') {
      this.service.remoteDecision(token,route,data)
      return res.end('{}')
    }
    const mode=data.agentMode===undefined?'Agent':data.agentMode
    if(!isAgentMode(mode) || !a.allowedModes.includes(mode))
      return res.writeHead(403).end(JSON.stringify({error:'This conversation mode is unavailable on remote devices. Choose a mode allowed by the host.'}))
    const request=a.request(data)
    req.socket.setTimeout(650000)
    const stop=()=>{this.service.cancelRemote(token);res.destroy()}
    const watch={id,token,mode,stop}
    this.streams.add(watch)
    let checking=false
    const timer=setInterval(()=>{
      if(checking) return
      checking=true
      void verify().catch(()=>{if(this.streams.has(watch)) stop()}).finally(()=>{checking=false})
    },3000)
    try {await this.service.remoteRun(request,res,token,verify)}
    finally {clearInterval(timer);this.streams.delete(watch)}
  }
}
