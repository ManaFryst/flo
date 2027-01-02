import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import {join} from 'node:path'
import { Agent } from './agent.ts'
import { Builtins } from './builtins.ts'
import { Capabilities } from './capabilities.ts'
import { Files, Journal, check, PublicError } from './persistence.ts'
import { destinationFetch } from './network.ts'
import { describe, normalizeUrl, openAI } from '../src/provider.ts'
import {digest,preferences} from './measurement.ts'
import type { ContextSettings,Generation, InputMessage, Model, MediaRef } from '../src/domain.ts'
import {MediaStore} from './media.ts'
import {MediaPolicy,attachments} from './mediaPolicy.ts'
import type { Decision } from '../src/agentTypes.ts'
import type { Remote } from './remote.ts'

type RequestData = {
  context?:ContextSettings; manual?:boolean; summaryModel?:Model
  providerId: string; thread: string
  id: string; url: string; key: string; provider: string; model: Model; mode: string
  generation: Generation; prompt: string; history: {role: 'user'|'assistant'; content: string; media?:MediaRef[]; runId?: string; localData?: boolean}[]
  approval: string; decision: Decision
}

export async function body(req: IncomingMessage, limit=4_000_000) {
  check(req.headers['content-type'] === 'application/json')
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    check(bytes <= limit, 'Request too large.')
    chunks.push(chunk)
  }
  const data = JSON.parse(Buffer.concat(chunks).toString())
  check(data && typeof data === 'object' && !Array.isArray(data))
  return data
}

function target(data: RequestData) {
  try {
    const url = normalizeUrl(data.url)
    check(typeof data.key === 'string')
    return { url, key: data.key, fetcher: destinationFetch(url) }
  } catch { throw new PublicError('Invalid provider address. Use private HTTP or HTTPS.') }
}

export class Service {
  media:MediaStore
  mediaPolicy:MediaPolicy
  capabilities: Capabilities
  journal: Journal
  current?: Agent
  remote?: Remote
  private owner?: string
  active?: Promise<void>
  builtins: Builtins
  changing = false
  private files: Files
  constructor(files = new Files(), home?: string) {
    this.files = files
    this.media=new MediaStore(join(files.directory,'media'))
    this.mediaPolicy=new MediaPolicy(files)
    this.capabilities = new Capabilities(files)
    this.journal = new Journal(files)
    this.builtins = new Builtins(files,this.capabilities.registry,home,()=>this.currentSecrets())
  }
  private currentSecrets() {
    const shared=this.files.read<{shares?:{key?:string}[]}>('remote',{})
    return [...this.capabilities.secrets(),...(this.builtins?.secrets() ?? []),
      ...(shared.shares ?? []).map(item=>item.key ?? '')].filter(Boolean)
  }
  async close() {
    this.current?.cancel()
    await this.remote?.close()
    await this.active
    await this.builtins.close()
    await this.capabilities.close()
  }
  async serveMedia(req:IncomingMessage,res:ServerResponse,token?:string,verify?:()=>Promise<void>) {
    const owner=digest(['media',token])
    if(req.method==='POST' && req.url==='/api/media') {
      const ref=await this.media.upload(req,owner)
      await verify?.()
      return res.end(JSON.stringify(ref))
    }
    const match=/^\/api\/media\/([a-f0-9]{64})$/.exec(req.url??'')
    check(req.method==='GET' && match)
    const asset=await this.media.get(match[1],owner)
    await verify?.()
    if(!asset) return res.writeHead(404).end()
    res.setHeader('Content-Type',asset.ref.type)
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cache-Control','no-store')
    return res.end(asset.bytes)
  }
  async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const host = `127.0.0.1:${req.socket.localPort}`
    const origin = req.headers.origin
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host ||
      Object.keys(req.headers).some(k=>k.startsWith('x-forwarded-') || k.startsWith('tailscale-') || k==='forwarded') ||
      req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['x-flo'] !== '1' ||
      (origin !== undefined || req.method !== 'GET') && origin !== `http://${host}`) {
      res.writeHead(403).end()
      return
    }
    const reply = (value: unknown) => res.end(JSON.stringify(value))
    try {
      await this.builtins.ready
      if(req.url==='/api/media'||req.url?.startsWith('/api/media/')) return await this.serveMedia(req,res)
      if (req.url==='/api/remote' && this.remote) {
        check(req.method==='GET'||req.method==='POST')
        return reply(await this.remote.admin(req.method==='POST'?await body(req,256000):undefined))
      }
      if (req.method === 'GET' && req.url === '/api/builtins') return reply(this.builtins.view())
      if (req.method === 'GET' && req.url === '/api/skills') {
        check(this.builtins.skills,'Skills are unavailable. Check skill storage and restart Flo.')
        return reply(this.builtins.skills.list())
      }
      if (req.method === 'GET' && req.url === '/api/capabilities') return reply(this.capabilities.view())
      check(req.method === 'POST')
      const data = await body(req)
      switch (req.url) {
        case '/api/skills': {
          const skills=this.builtins.skills
          check(skills,'Skills are unavailable. Check skill storage and restart Flo.')
          if (data.action==='view') return reply(skills.view(data))
          check(['approve','reject','disable','delete'].includes(data.action))
          check(!this.changing, 'Another configuration change is in progress.')
          this.changing = true
          try {
            this.current?.cancel()
            await this.active
            skills.change(data)
            return reply(skills.list())
          } finally { this.changing = false }
          }
        case '/api/media-models':
          this.mediaPolicy.configure(normalizeUrl(data.url),data.providerId,data.modes)
          return reply({})
        case '/api/builtins':
          check(!this.changing, 'Another configuration change is in progress.')
          this.changing = true
          try {
            this.current?.cancel()
            await this.active
            return reply(await this.builtins.change(data))
          } finally { this.changing = false }
        case '/api/capabilities':
          check(!this.changing, 'Another configuration change is in progress.')
          check(!this.current || !['save','remove','connect','test','reconnect'].includes(data.action),
            'Wait for the active run to finish or stop it before changing server connections.')
          this.changing = true
          try { await this.capabilities.change(data) } finally { this.changing = false }
          return reply(this.capabilities.view())
        case '/api/discover': {
          const dest = target(data)
          try {
            const models = await openAI.discover({ ...dest, signal: AbortSignal.timeout(12000) })
            check(!dest.key || !JSON.stringify(models).includes(dest.key))
            this.mediaPolicy.discover(dest.url,models)
            return reply(models)
          }
          catch (error) { throw new PublicError(describe(error)) }
        }
        case '/api/stop':
        case '/api/decision':
          check(this.current && this.current.run.id === data.id, 'Run is no longer active.')
          if (req.url === '/api/stop') this.current.cancel()
          else this.current.decide(data.approval, data.decision)
          return reply({})
        case '/api/run': return await this.start(data, res)
        default: res.writeHead(404).end()
      }
    } catch (error) {
      if (res.headersSent) return res.destroy()
      res.statusCode = 400
      reply({ error: error instanceof PublicError ? error.message : 'Local service request failed.' })
    }
  }
  cancelRemote(token:string) {
    if(this.owner===token) this.current?.cancel()
  }
  remoteDecision(token:string,route:string,data:Record<string,any>) {
    check(token && this.owner===token && this.current && this.current.run.id===data.id)
    if(route==='/api/stop') return this.current.cancel()
    check(route==='/api/decision' && (data.decision==='once'||data.decision==='deny'))
    this.current.decide(data.approval,data.decision)
  }
  async remoteRun(data:Record<string,any>, res:ServerResponse, token:string, verify:()=>Promise<void>) {
    check(token)
    await this.start(data as RequestData,res,{token,verify})
  }
  private async start(data: RequestData, res: ServerResponse, peer?:{token:string;verify:()=>Promise<void>}) {
    check(!this.current && !this.changing, 'Another run or configuration change is active. Wait for completion.')
    const { id, provider, prompt, generation, mode } = data
    check(typeof id === 'string' && /^[\da-f-]{36}$/.test(id) && !this.journal.find(id), 'Invalid or previously used run ID.')
    check(typeof provider === 'string' && typeof prompt === 'string' && typeof data.model?.id === 'string' &&
      typeof generation?.stream === 'boolean' && ['auto','disabled','enabled'].includes(mode))
    check(Object.keys(generation).every(k => ['stream','temperature','top_p','max_tokens','frequency_penalty','presence_penalty'].includes(k)))
    const dest = target(data)
    check(typeof data.providerId === 'string' && typeof data.thread === 'string')
    const model=peer?data.model:this.mediaPolicy.model(dest.url,data.providerId,data.model)
    const owner=digest(['media',peer?.token])
    const scope = createHash('sha256').update(JSON.stringify([data.providerId, dest.url, model.id, data.thread,
      ...peer ? ['remote',peer.token] : []])).digest('hex')
    const allowed = mode !== 'disabled' && (mode === 'enabled' || !model.supported || model.supported.includes('tools'))
    const history: InputMessage[] = []
    const revisions:string[]=[]
    const boundaries=new Map<number,number>()
    const settings=preferences(data.context)
    const included=new Set<string>()
    let priorLocal = false
    for (const [index,{ role, content, runId, localData,media:items }] of data.history.entries()) {
      check((role === 'assistant' || role === 'user') && typeof content === 'string')
      const record = role === 'assistant' && runId ? this.journal.find(runId) : undefined
      if (localData || record?.run.localData) {
        priorLocal = true
        check(record?.scope === scope || ['127.0.0.1','[::1]'].includes(new URL(dest.url).hostname),
          'This conversation contains local tool data. Start a new chat before switching providers or using expired history.')
      }
      boundaries.set(revisions.length,history.length)
      if (allowed && settings.mode!=='none' && record && record.scope === scope && this.capabilities.registry.available().length) {
        check(!included.has(record.run.id),'Repeated history entry.')
        included.add(record.run.id)
        history.push(...record.exchanges)
      }
      if(items!==undefined) {
        check(role==='user')
        const {media,notes}=attachments(this.media,owner,model,items,index===data.history.length-1 && data.manual!==true)
        if(content||notes.length||media.length) history.push({role,content:[content,...notes].filter(Boolean).join('\n'),...(media.length?{media}:{})})
      } else if (content) history.push({role, content})
      revisions.push(digest([role,content,runId,!!localData,...items?.map(m=>m.hash)??[]]))
    }
    check(history.length && Buffer.byteLength(JSON.stringify(history)) <= 4_000_000, 'Empty or oversized conversation. Start a new chat.')
    res.setHeader('Content-Type', 'application/x-ndjson')
    const secrets = [dest.key, ...this.currentSecrets()].filter(Boolean)
    this.owner=peer?.token
    const agent = this.current = new Agent({
      id, provider, model: model.id, history, prompt, useTools: allowed,
      registry: this.capabilities.registry, limits: this.capabilities.state.limits,
      secrets, ...this.builtins.session(secrets,dest.url,this.capabilities.state.limits.toolSeconds,priorLocal,!!peer,this.capabilities.state.limits.resultBytes),
      authorize:peer?.verify,
      context:{files:this.journal.files,scope,thread:digest([data.thread,peer?.token]),dest,model,generation,
        resolveMedia:async hash=>{
          const asset=await this.media.get(hash,owner)
          check(asset,'Attachment unavailable. Attach it again.')
          return asset.bytes.toString('base64')
        },
        settings,manual:data.manual===true,revisions,boundaries,priorLocal,
        summaryModel:!peer && settings.summaryModel && data.summaryModel?.id===settings.summaryModel?data.summaryModel:undefined},
      describe, checkpoint: record => this.journal.put({...record, scope}),
      emit: event => {
        if (!res.destroyed) {
          res.write(JSON.stringify(event) + '\n')
          if (res.writableLength > 8_000_000) agent.cancel()
        }
      },
    })
    if (priorLocal) agent.run.localData = true
    res.on('close', () => { if (!res.writableEnded) agent.cancel() })
    try { this.active=agent.start(); await this.active; res.end() }
    finally { this.current = undefined; this.active = undefined; this.owner=undefined }
  }
}
