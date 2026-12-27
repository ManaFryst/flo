import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { isIP, type Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { readFile, mkdtemp, rm, chmod } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { RemoteView } from '../src/remoteTypes.ts'
import { check, PublicError, type Files } from './persistence.ts'
import { Access, cookie, sessionToken } from './remoteAccess.ts'
import { identify, inspect, serve } from './tailnet.ts'
import { body, type Service } from './service.ts'

// Compare the kernel credentials of our Unix peer with those of the local
// tailscaled control socket. Never accept a TCP client or trust header identity.
const credentials = `
import socket,struct,sys
def peer(s):
    return struct.unpack("3i",s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))[:2]
with socket.socket(fileno=3) as source, socket.socket(socket.AF_UNIX) as daemon:
    daemon.connect("/run/tailscale/tailscaled.sock")
    pid,uid=peer(daemon)
    sys.exit(0 if uid==0 and pid>1 and peer(source)==(pid,uid) else 1)
`
export function fromDaemon(socket:Socket):Promise<boolean> {
  const fd=(socket as Socket & {_handle?:{fd?:number}})._handle?.fd
  if (socket.remoteAddress || typeof fd!=='number' || fd<3) return Promise.resolve(false)
  return new Promise(resolve=>{
    const child=spawn('/usr/bin/python3',['-I','-S','-c',credentials],{
      stdio:['ignore','ignore','ignore',fd],env:{},timeout:2000,killSignal:'SIGKILL',
    })
    child.on('error',()=>resolve(false))
    child.on('close',code=>resolve(code===0))
  })
}

export function ingress(req:IncomingMessage,origin:string) {
  const headers=req.headersDistinct
  const one=(name:string)=>headers[name]?.length===1?headers[name]![0]:undefined
  const ip=one('x-forwarded-for')
  check(ip && isIP(ip) && !ip.includes('%') && one('host')==='localhost' &&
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
const backend={inspect,identify,serve,fromDaemon,asset:(path:string)=>readFile('dist'+path)}
type Watch={id:string;token:string;stop:()=>void}

export class Remote {
  private service:Service
  private backend:typeof backend
  private access:Access
  private socket?:string
  private server?:Server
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
    this.generation++
    this.origin=''
    this.cancel()
    const server=this.server,shutdown=this.shutdown,path=this.socket
    this.server=this.shutdown=this.socket=undefined
    if(server) {server.close();server.closeAllConnections()}
    try {await shutdown?.()}
    finally {if(path) await rm(path.slice(0,path.lastIndexOf('/')),{recursive:true,force:true})}
  }
  async close() {
    this.closing=true
    await this.stop()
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
    const dir=await mkdtemp('/tmp/flo-ingress-')
    const socket=join(dir,'gateway.sock')
    const server=createServer({maxHeaderSize:16384,requestTimeout:15000,headersTimeout:10000},(req,res)=>{
      void this.handle(req,res).catch(()=>{
        if (!res.headersSent) res.writeHead(403).end()
        else res.destroy()
      })
    })
    server.maxConnections=32
    server.maxRequestsPerSocket=100
    server.setTimeout(650000)
    this.socket=socket
    this.server=server
    try {
      check(!this.closing && epoch===this.generation)
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject)
        server.listen(socket,resolve)
      })
      await chmod(socket,0o600)
      const shutdown=await this.backend.serve(port,socket,()=>{
        if(epoch===this.generation) {
          this.issue='Serve stopped. Check Tailscale and restart remote access.'
          void this.stop().catch(()=>{})
        }
      })
      if(epoch!==this.generation || this.closing) {await shutdown();throw new PublicError('Serve stopped.')}
      this.shutdown=shutdown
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
        if(action==='disable') {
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
          const net=await this.backend.inspect(a.state.port,this.socket)
          check(net.connected && net.tailnet,net.status)
          if(!a.state.tailnet) a.save({tailnet:net.tailnet})
          check(net.tailnet===a.state.tailnet,'Tailnet changed. Re-enable remote access.')
          if(action==='share') {this.cancel();a.share(data.provider,data.key)}
          else if(action==='device' && data.approved===true) {this.cancel(id);a.device(net,id,true)}
          else if(action==='code') {check(this.origin);code=a.issue(net,id)}
          else throw new PublicError('Unknown remote action.')
        }
      }
      const net=await this.backend.inspect(a.state.port,this.socket)
      a.reconcile(net)
      const {revision,port,enabled,devices,tailnet}=a.state
      const same=tailnet===net.tailnet
      const live=enabled && net.ready && same && this.origin===`https://${net.host}:${port}`
      if(!live) this.cancel()
      return {revision,port,enabled,version:net.version,connected:net.connected,code,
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
    const net=await this.backend.inspect(this.access.state.port,this.socket)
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
    check(this.origin && await this.backend.fromDaemon(req.socket))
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
    check(req.method==='POST' && ['/api/run','/api/decision','/api/stop','/api/logout'].includes(route))
    const data=await body(req,route==='/api/run'?2_000_000:2048)
    const verify=async()=>{
      const current=await this.resolve(ip,epoch)
      check(current.id===id && a.valid(current.net,id,token) && !res.destroyed)
    }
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
    const request=a.request(data)
    const stop=()=>{this.service.cancelRemote(token);res.destroy()}
    const watch={id,token,stop}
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
