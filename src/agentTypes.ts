import type { Usage } from './domain'

export type Permission = 'ask' | 'allow' | 'deny'
export type BuiltinsView = {
  revision: string
  workspace: string
  groups: { id: string; name: string; enabled: boolean; status: string; tools: { name: string; permission: Permission }[] }[]
  scopes: { path: string; name?: string; mode: 'full'|'read'|'ask'|'deny'; enabled: boolean }[]
  profile: 'workspace'|'read'
  sandbox: { available: boolean; detail: string; version: string; limits: string }
  search: { primary: 'exa'|'tinyfish'; fallback: 'none'|'exa'|'tinyfish'; configured: boolean; tested: boolean }
}
export type Source = { id: number; title?: string; url: string; provider: string; published?: string; retrieved: string }
export type Execution = {
  id: string; profile: string; stdout: string; stderr: string; exitCode?: number|null
  truncated: boolean; state: string; duration?: number
}
export type ToolView = {
  id: string
  originalName: string
  description: string
  inputSchema: Record<string, unknown>
  enabled: boolean
  permission: Permission
  error?: string
}
export type ServerView = {
  revision: string
  id: string
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  cwd?: string
  url?: string
  enabled: boolean
  timeout: number
  hasSecrets: boolean
  confirmed: boolean
  status: 'connected' | 'connecting' | 'disconnected' | 'error'
  error?: string
  tools: ToolView[]
}
export const defaults = {
  iterations: 12, calls: 24, toolSeconds: 60, activeSeconds: 600, resultBytes: 16384, repeats: 3,
}
export type Limits = typeof defaults
export type CapabilitiesState = { servers: ServerView[]; limits: Limits }
export type Decision = 'once' | 'always' | 'deny'
export type Trace = {
  onceOnly?: boolean
  policy?: string
  execution?: Execution
  id: string
  name: string
  server: string
  arguments: unknown
  status: 'awaiting_approval' | 'running' | 'completed' | 'denied' | 'failed' | 'timed_out' | 'cancelled'
  approval?: string
  duration?: number
  result?: string
  truncated?: boolean
  types?: string[]
}
export type Step = { content: string; reasoning: string; traces: Trace[] }
export type Count = { tokens:number; source:'estimated'|'calibrated'|'local estimate'; generic:number; local?:number }
export type Attempt = {
  kind:'chat'|'summary'; model:string; status:'pending'|'complete'|'partial'|'overflow'|'unsupported'
  count:Count; usage?:Usage; elapsed?:number; first?:number
}
export type Totals = { requests:number; input?:number; output?:number; partial?:boolean }
export type Checkpoint = {
  id:string; scope:string; revision:string; covered:number; retained:number; time:string; boundary?:number
  model:string; reason:string; text:string; before:Count; after:Count; usage?:Usage; localData:boolean
}
export type ContextView = {
  skills?: {listed:string[]; loaded:string[]}
  count:Count; window?:number; source:string; hard?:number; threshold?:number; reserve:number; output?:number
  auto:boolean; recent:number; summary:number; tokenizer:boolean; reasoning?:boolean; cache?:boolean
  input?:number; maximum?:number; outputControlled?:boolean
  breakdown:Record<string,number>; mode:string; available:number; selected:string[]; reasons:Record<string,string>
  activated:string[]; schemaBytes:number; checkpoint?:Checkpoint; compacting?:boolean; compacted?:boolean
  attempts:Attempt[]; run:Totals; session:Totals
}
export type Run = {
  skillLoads?: {name:string;path:string;hash:string}[]
  context?:ContextView
  localData?: boolean
  sources?: Source[]
  id: string
  state: 'generating' | 'awaiting_approval' | 'executing_tools' | 'completed' | 'cancelled' | 'failed' | 'limit_reached' | 'interrupted'
  iterations: number
  executed: number
  steps: Step[]
  provider: string
  model: string
  error?: string
  usage?: Usage
  inspector?: {
    runtime: string
    prompt: string
    tools: number
    messages: number
    request: unknown
  }
}
