import type { Usage } from './domain'

export type Permission = 'ask' | 'allow' | 'deny'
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
export type Run = {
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
