import {createHash} from 'node:crypto'
import type {ContextSettings, Model} from '../src/domain.ts'
import type {Count} from '../src/agentTypes.ts'
import {check} from './persistence.ts'
import {estimate} from '../src/estimate.ts'
export {estimate}

export type Destination={url:string;key:string;fetcher:typeof fetch}
export const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const limit=(n:unknown)=>typeof n==='number' && Number.isSafeInteger(n) && n>0 && n<=100_000_000?n:undefined
export function preferences(raw:ContextSettings={}):ContextSettings {
  check(raw && typeof raw==='object' && !Array.isArray(raw))
  const result:ContextSettings={}
  for(const field of ['window','input','output','budget','reserve','summary','recent','percent'] as const) {
    const n=raw[field]
    if(n===undefined) continue
    check(limit(n) || (n===0 && ['reserve','recent','percent'].includes(field)),'Invalid context setting.')
    check(field!=='percent'||n<=80,'Choose a reserve from 0 to 80%.')
    result[field]=n
  }
  check(!raw.mode || ['all','dynamic','none'].includes(raw.mode))
  check(!raw.measurement || ['auto','estimate','local'].includes(raw.measurement))
  if(raw.summaryModel) check(typeof raw.summaryModel==='string' && raw.summaryModel.length<=256)
  return {...result,auto:raw.auto!==false,mode:raw.mode||'all',measurement:raw.measurement||'auto',summaryModel:raw.summaryModel||undefined}
}
export function budget(model:Model,c:ContextSettings,requested?:number,runtime?:number) {
  const min=(...values:(number|undefined)[])=>{
    const known=values.filter((n):n is number=>n!==undefined)
    return known.length?Math.min(...known):undefined
  }
  const window=min(c.window,runtime,limit(model.contextLength))
  const source=!window?'unknown':window===runtime?'running server':window===c.window?'override':'model metadata'
  const input=min(c.input,limit(model.inputLimit))
  const maximum=min(c.output,limit(model.outputLimit))
  const output=min(maximum,c.budget??limit(requested)??(window?Math.min(8192,Math.ceil(window/4)):undefined))
  const hard=min(input,window===undefined?undefined:window-(output??0))
  check(hard===undefined||hard>0,'Output budget leaves no input capacity. Reduce the response budget.')
  const reserve=hard?Math.min(Math.floor(hard*.8),c.reserve??Math.ceil(hard*(c.percent??15)/100)):0
  const threshold=hard?hard-reserve:undefined
  const recent=Math.min(c.recent??15000,Math.floor((threshold??16000)*.25))
  const summary=Math.min(c.summary??2048,maximum??Infinity,window?Math.ceil(window/8):2048)
  const outputControlled=!model.supported || model.supported.some(k=>['max_tokens','max_completion_tokens'].includes(k))
  return {window,source,input,maximum,output,outputControlled,hard,reserve,threshold,recent,summary}
}

// Serialization includes role markers, call arguments and schemas. This is
// deliberately an approximation, even when the template endpoint responds.
export function mediaEstimate(messages:import('../src/domain.ts').InputMessage[]) {
  return messages.reduce((n,m)=>n+(m.media?.reduce((sum,r)=>sum+
    (r.type.startsWith('video/')?Math.ceil(r.duration||1)*512:1024),0)??0),0)
}
export function generic(body:any) {
  return 4+mediaEstimate(body.messages)+body.messages.reduce((n:number,m:unknown)=>n+4+estimate(JSON.stringify(m)),0)
    +(body.tools?.length?estimate(JSON.stringify(body.tools)):0)
}
type Anchor={prefix:string;length:number;tokens:number;ratio:number}
const anchors=new Map<string,Anchor>()
export class Meter {
  dest:Destination
  model:Model
  mode:ContextSettings['measurement']
  scope:string
  window?:number
  template=''
  private memo=new Map<string,number>()
  constructor(dest:Destination,model:Model,mode:ContextSettings['measurement'],scope:string) {
    this.dest=dest;this.model=model;this.mode=mode;this.scope=scope
  }
  private async diagnostic(path:string,signal:AbortSignal,body?:object) {
    const {key,url,fetcher}=this.dest
    const response=await fetcher(new URL(path,url),{signal,method:body?'POST':'GET',redirect:'error',
      headers:{...(key?{Authorization:`Bearer ${key}`}:{}),'Content-Type':'application/json'},body:JSON.stringify(body)})
    if(!response.ok || !response.body) {void response.body?.cancel();throw Error()}
    const reader=response.body.getReader(), chunks:Uint8Array[]=[]
    let bytes=0
    try {
      for(;;) {
        const {done,value}=await reader.read()
        if(done) break
        if((bytes+=value.length)>8_000_000) throw Error()
        chunks.push(value)
      }
    } finally {void reader.cancel().catch(()=>{})}
    return JSON.parse(Buffer.concat(chunks).toString())
  }
  async detect(signal:AbortSignal) {
    const base=new URL(this.dest.url)
    if(!['127.0.0.1','[::1]'].includes(base.hostname)||base.pathname!=='/v1'||
      !(this.mode==='local'||this.model.basalt)) return
    try {
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(1200)])
      const props=await this.diagnostic('/props',deadline)
      if(!props.basalt || props.is_sleeping || !limit(props.default_generation_settings?.n_ctx)) return
      if(props.model_alias!==this.model.id) {
        const models=await this.diagnostic('/v1/models',deadline)
        if(models.data?.length!==1 || models.data[0].id!==this.model.id || models.data[0].asleep) return
      }
      this.window=props.default_generation_settings.n_ctx
      this.template=digest([props.chat_template,props.build_info,this.window])
    } catch {signal.throwIfAborted()}
  }
  private key(body:any) {
    return digest([this.dest.url,this.scope,this.template,this.model,body.tools,body.tool_choice,body.reasoning_effort,
      body.messages[0]?.role==='system'?body.messages[0]:null])
  }
  fallback(body:any):Count {
    const size=generic(body)
    const anchor=anchors.get(this.key(body))
    if(!anchor) return {tokens:size,generic:size,source:'estimated'}
    const same=body.messages.length>=anchor.length && digest(body.messages.slice(0,anchor.length))===anchor.prefix
    const added=same?generic({messages:body.messages.slice(anchor.length)})-4:size
    return {tokens:(same?anchor.tokens:0)+Math.ceil(added*Math.max(1,anchor.ratio)),generic:size,source:'calibrated'}
  }
  async measure(body:any,signal:AbortSignal,beforeSend?:()=>void):Promise<Count> {
    const fallback=this.fallback(body)
    if(!this.template || this.mode==='estimate' || body.messages.some((m:any)=>m.media)) return fallback
    const id=digest(body)
    let validationError:unknown
    const validate=()=>{try {beforeSend?.()} catch(error) {validationError=error;throw error}}
    try {
      let local=this.memo.get(id)
      if(!local) {
        const deadline=AbortSignal.any([signal,AbortSignal.timeout(1800)])
        validate()
        const rendered=await this.diagnostic('/apply-template',deadline,body)
        if(typeof rendered.prompt!=='string'||!rendered.prompt) return fallback
        validate()
        const data=await this.diagnostic('/tokenize',deadline,{content:rendered.prompt,parse_special:true})
        if(!Array.isArray(data.tokens)||!data.tokens.length||!data.tokens.every(Number.isSafeInteger)) return fallback
        local=data.tokens.length as number
        this.memo.set(id,local)
      }
      return {...fallback,local,tokens:local,source:'local estimate'}
    } catch {if(validationError) throw validationError;signal.throwIfAborted();return fallback}
  }
  observe(body:any,input:number) {
    if(!input) return
    if(anchors.size>=128) anchors.delete(anchors.keys().next().value!)
    anchors.set(this.key(body),{prefix:digest(body.messages),length:body.messages.length,tokens:input,ratio:input/generic(body)})
  }
}
