import type { Run } from './agentTypes'

export type View = 'chat' | 'settings' | 'prompt' | 'capabilities'
export type ToolCall = {id:string;type:'function';function:{name:string;arguments:string}}
export type Definition = {type:'function';function:{name:string;description:string;parameters:Record<string,unknown>}}
export type Usage = {
  input?:number; output?:number; reasoning?:number; cached?:number; uncached?:number
  creation?:number; visible?:number; total?:number; raw?:Record<string,unknown>; timings?:Record<string,number>
}
export type ContextSettings = {
  auto?:boolean; percent?:number; reserve?:number; recent?:number; summary?:number
  mode?:'all'|'dynamic'|'none'; measurement?:'auto'|'estimate'|'local'
  window?:number; input?:number; output?:number; budget?:number
  summaryModel?:string
}
export type ToolMode = 'auto' | 'enabled' | 'disabled'
export type MediaRef = {hash:string;type:string;size:number;duration?:number}
export type MediaModes = Partial<Record<'image'|'video',ToolMode>>
export type Model = {
  image?:boolean; video?:boolean
  id:string; supported?:string[]; contextLength?:number; inputLimit?:number; outputLimit?:number
  reasoning?:boolean; basalt?:boolean
}
export type Provider = {
  id: string
  name: string
  url: string
  enabled: boolean
  model: string
  models: Model[]
  toolModes?: Record<string, ToolMode>
  mediaModes?:Record<string,MediaModes>
  contexts?:Record<string,ContextSettings>
}
export type Parameter = 'temperature' | 'top_p' | 'max_tokens' | 'frequency_penalty' | 'presence_penalty'
export type Generation = Partial<Record<Parameter, number>> & { stream: boolean }
export type Prompt = { enabled: boolean; text: string }
export const defaultPrompt: Prompt = { enabled: true, text: 'You are a helpful assistant.' }
export type Settings = {
  providers: Provider[]
  selected: string
  generation: Generation
  prompt: Prompt
}
export const defaults: Settings = {
  providers: [], selected: '', generation: { stream: true }, prompt: defaultPrompt,
}
export function effectiveModel(provider:Provider,id=provider.model):Model {
  const model=provider.models.find(m=>m.id===id)??{id}
  const enabled=(kind:'image'|'video')=>{
    const mode=provider.mediaModes?.[id]?.[kind]
    return mode==='enabled'||(mode!=='disabled'&&model[kind]===true)
  }
  return {...model,image:enabled('image'),video:enabled('video')}
}
export type Message = { id: string; content: string; media?:MediaRef[] } & (
  | { role: 'user' }
  | {
    role: 'assistant'
    providerId: string
    providerName: string
    model: string
    raw: string
    reasoning: string
    status: 'pending' | 'thinking' | 'writing' | 'complete' | 'error' | 'stopped'
    error?: string
    run?: Run
  }
)
export type Thread = { id: string; messages: Message[]; compact?:Run; agentMode?:import('./modes').AgentMode }
export type Archive = { current: string; threads: Thread[] }
export const emptyThread = (): Thread => ({ id: crypto.randomUUID(), messages: [] })
export function selectedProvider(s: Settings) {
  return s.providers.find(p => p.id === s.selected && p.enabled) ?? s.providers.find(p => p.enabled)
}
export type InputMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; media?:MediaRef[]; tool_calls?: ToolCall[]; tool_call_id?: string }
export function context(messages: Message[], prompt: Prompt): InputMessage[] {
  const result: InputMessage[] = []
  if (prompt.enabled && prompt.text.trim()) result.push({ role: 'system', content: prompt.text })
  for (const m of messages) {
    if (m.content) result.push({ role: m.role, content: m.content })
  }
  return result
}
