import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { Provider } from '../src/domain.ts'
import {effectiveModel} from '../src/domain.ts'
import { normalizeUrl } from '../src/provider.ts'
import { validateDestination } from './network.ts'
import { check, Files } from './persistence.ts'
import type { Network } from './tailnet.ts'
import {preferences} from './measurement.ts'
import {agentModes,type AgentMode} from '../src/modes.ts'
import {modeFor} from './modes.ts'

type Share = {provider:Provider;key:string}
type Grant = {id:string; last?:string; sessions:{digest:string;expires:number}[]}
type State = {enabled:boolean;port:number;tailnet:string;revision:string;devices:Grant[];shares:Share[];allowedModes?:AgentMode[]}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const matches=(s:string,hash:string)=>timingSafeEqual(Buffer.from(digest(s)),Buffer.from(hash))
export const cookieName='__Host-flo'
const lifetime=30*86400
export const cookie=(token:string)=>`${cookieName}=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token?lifetime:0}`

export function sessionToken(header='') {
  const fields=header.split(';').map(x=>x.trim()).filter(x=>x.startsWith(cookieName+'='))
  if(fields.length!==1) return ''
  const value=fields[0].slice(cookieName.length+1)
  return /^[a-f0-9]{64}$/.test(value)?value:''
}

function providerShare(provider:Provider,key:string):Share {
  check(provider?.enabled===true && typeof provider.name==='string' && provider.name.length>0 && provider.name.length<=100)
  check(typeof provider.id==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(provider.id))
  check(typeof key==='string' && (!key || /^[!-~]{4,1024}$/.test(key)), 'Check the key format before sharing.')
  const url=normalizeUrl(provider.url)
  validateDestination(url)
  check(Array.isArray(provider.models) && provider.models.length<=1000)
  const ids=new Set([provider.model,...provider.models.map(m=>m.id)].filter(Boolean))
  const models=[...ids].map(id=>{
    check(typeof id==='string' && id.length<=256)
    const m=provider.models.find(m=>m.id===id)
    const supported=m?.supported
    const {image,video}=effectiveModel(provider,id)
    return {id,image,video,contextLength:Number(m?.contextLength)||undefined,inputLimit:Number(m?.inputLimit)||undefined,
      outputLimit:Number(m?.outputLimit)||undefined,basalt:m?.basalt===true,reasoning:m?.reasoning===true||undefined,
      supported:Array.isArray(supported)?supported.filter(x=>['tools','tool_choice','temperature','top_p','frequency_penalty','presence_penalty','max_tokens','max_completion_tokens'].includes(x)):undefined}
  })
  check(models.length,'Select a model before sharing.')
  const toolModes=Object.fromEntries(models.map(({id})=>{
    const mode=provider.toolModes?.[id]??'auto'
    check(['enabled','disabled','auto'].includes(mode))
    return [id,mode]
  }))
  const contexts=Object.fromEntries(models.map(({id})=>[id,{...preferences(provider.contexts?.[id]),summaryModel:undefined}]))
  const safe={id:provider.id,name:provider.name,enabled:true,model:models[0].id,models,toolModes,contexts}
  check(!key || !JSON.stringify(safe).includes(key))
  return {provider:{...safe,url},key}
}

export class Access {
  private files: Files
  private codes = new Map<string,{hash:string;until:number;remaining:number}>()
  state:State
  constructor(files:Files) {
    this.files=files
    this.state=files.read<State>('remote',{revision:crypto.randomUUID(),enabled:false,port:8443,tailnet:'',devices:[],shares:[]})
  }
  save(next:Partial<State>,revision=true) {
    const state={...this.state,...next,revision:revision?crypto.randomUUID():this.state.revision}
    this.files.save('remote',state)
    this.state=state
  }
  reconcile(net:Network) {
    const s=this.state
    if(!net.connected || !net.tailnet || net.tailnet!==s.tailnet) return
    const devices=s.devices.filter(d=>net.peers.some(p=>p.id===d.id))
    if(devices.length!==s.devices.length) {
      this.codes.clear()
      this.save({devices})
    }
  }
  grant(net:Network,id:string) {
    if(!net.connected || !net.ready || !net.tailnet || net.tailnet!==this.state.tailnet ||
      !this.state.enabled || !net.peers.some(p=>p.id===id)) return
    return this.state.devices.find(d=>d.id===id)
  }
  device(net:Network,id:string,approved:boolean) {
    check(net.tailnet===this.state.tailnet && net.connected && net.peers.some(p=>p.id===id))
    const devices=this.state.devices.filter(d=>d.id!==id)
    if(approved) devices.push({id,sessions:[]})
    this.codes.delete(id)
    this.save({devices})
  }
  revoke(id:string,remove=false) {
    this.codes.delete(id)
    const devices=this.state.devices.filter(d=>!remove || d.id!==id)
    this.save({devices:devices.map(d=>d.id===id?{...d,sessions:[]}:d)})
  }
  disable() {
    this.codes.clear()
    this.save({enabled:false,devices:this.state.devices.map(d=>({...d,sessions:[]}))})
  }
  issue(net:Network,id:string) {
    check(this.grant(net,id),'Enable access and approve this device first.')
    const code=randomInt(100000000).toString().padStart(8,'0')
    this.codes.set(id,{hash:digest(code),until:Date.now()+300000,remaining:5})
    return code
  }
  pair(net:Network,id:string,code:unknown) {
    const d=this.grant(net,id), item=this.codes.get(id)
    check(d && item && item.until>Date.now() && item.remaining>0,'Request a new pairing code locally.')
    item.remaining--
    check(typeof code==='string' && /^\d{8}$/.test(code) && matches(code,item.hash),'Invalid pairing code.')
    this.codes.delete(id)
    const token=randomBytes(32).toString('hex')
    const sessions=[...d.sessions.filter(s=>s.expires>Date.now()).slice(-3),{digest:digest(token),expires:Date.now()+lifetime*1000}]
    this.save({devices:this.state.devices.map(x=>x===d?{...d,sessions,last:new Date().toISOString()}:x)},false)
    return token
  }
  valid(net:Network,id:string,token:string) {
    const d=this.grant(net,id)
    return !!token && !!d?.sessions.some(s=>s.expires>Date.now() && matches(token,s.digest))
  }
  seen(id:string) {
    const d=this.state.devices.find(d=>d.id===id)
    if(d && (!d.last || Date.now()-Date.parse(d.last)>60000)) {
      this.save({devices:this.state.devices.map(x=>x===d?{...d,last:new Date().toISOString()}:x)},false)
    }
  }
  logout(id:string,token:string) {
    this.save({devices:this.state.devices.map(d=>d.id!==id?d:{...d,sessions:d.sessions.filter(s=>!matches(token,s.digest))})},false)
  }
  share(provider:Provider,key:string) {
    const item=providerShare(provider,key)
    const shares=this.state.shares.filter(x=>x.provider.id!==item.provider.id)
    check(shares.length<16)
    this.save({shares:[...shares,item]})
  }
  providers() { return this.state.shares.map(({provider})=>({...provider,url:''})) }
  get allowedModes() {return this.state.allowedModes??[...agentModes]}
  request(data:Record<string,any>) {
    const agentMode=modeFor(data.agentMode)
    check(this.allowedModes.includes(agentMode),'This conversation mode is disabled for remote devices.')
    const item=this.state.shares.find(x=>x.provider.id===data.providerId)
    const model=item?.provider.models.find(m=>m.id===data.model?.id)
    check(item && model,'Select a shared model.')
    const {provider,key}=item
    check(!data.url && !data.key && typeof data.thread==='string' && data.thread.length<=128)
    check(Array.isArray(data.history) && data.history.length<=500 && typeof data.prompt==='string' && data.prompt.length<=64000)
    check(data.generation && Object.entries(data.generation).every(([k,v])=> k==='stream'?typeof v==='boolean':
      typeof v==='number' && Number.isFinite(v) && (k==='max_tokens'?Number.isInteger(v)&&v>=1&&v<=32768:Math.abs(v)<=2)))
    return {...data,agentMode,context:provider.contexts?.[model.id],summaryModel:undefined,provider:provider.name,providerId:provider.id,model,mode:data.mode==='disabled'?'disabled':provider.toolModes![model.id],url:provider.url,key}
  }
}
