import { createHash } from 'node:crypto'
import Ajv from 'ajv'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { Definition } from '../src/domain.ts'
import type { ToolView } from '../src/agentTypes.ts'
import { check } from './persistence.ts'

export type ToolSpec = {name: string; description?: string; inputSchema: Record<string, unknown>}
export type Invoke = (name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number) => Promise<unknown>
export type Prepared = {
  onceOnly?: boolean
  policy?: string
  invoke: Invoke
}
export type Registered = ToolView & {
  name: string; source: 'mcp' | 'builtin'; serverId: string; server: string
  valid: (args: unknown) => boolean; invoke: Invoke; version: string
}
export type Grant = Pick<ToolView, 'permission' | 'enabled'> & { version: string }
export function availableToPeer(tool: Registered) {
  return tool.source === 'builtin' && (['native:filesystem','native:search','native:fetch'].includes(tool.serverId) ||
    tool.serverId === 'native:skills' && tool.originalName === 'load_skill')
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')

function validator(schema: ToolSpec['inputSchema']) {
  check(schema?.type === 'object' && Buffer.byteLength(JSON.stringify(schema)) <= 65536)
  const options = { strict: false, ownProperties: true, validateFormats: true, logger: false as const }
  const engine = String(schema.$schema ?? '').includes('draft-07') ? new Ajv(options) : new Ajv2020(options)
  addFormats(engine)
  check(!schema.$async)
  return engine.compile(schema)
}

// A registry entry captures one live source. Replacing or detaching a source
// invalidates every in-flight reference, including pending one-shot approvals.
export class Registry {
  entries = new Map<string, Registered>()
  grants: Record<string, Grant>
  persist: () => void
  constructor(grants: Record<string, Grant> = {}, persist = () => {}) {
    this.grants = grants
    this.persist = persist
  }
  detach(serverId: string) {
    for (const [name, t] of this.entries) if (t.serverId === serverId) this.entries.delete(name)
  }
  attach(serverId: string, server: string, specs: ToolSpec[], invoke: Invoke, source: Registered['source'] = 'mcp') {
    this.detach(serverId)
    const names = new Set<string>()
    const tools: Registered[] = []
    for (const spec of specs) {
      check(typeof spec.name === 'string' && spec.name.length > 0 && spec.name.length <= 512 && !names.has(spec.name), 'Duplicate or invalid tool name.')
      names.add(spec.name)
      const id = serverId + ':' + hash(spec.name)
      const name = source === 'builtin' && serverId.startsWith('native:')
        ? spec.name : `${source}_${spec.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 34)}_${hash(id).slice(0, 20)}`
      check(!this.entries.has(name) && !tools.some(t => t.name === name), 'Tool name collision.')
      const version = hash(spec)
      const prior = this.grants[id]
      const grant: Grant = prior?.version === version
        ? { version, permission: prior.permission, enabled: prior.enabled }
        : { version, permission: 'ask', enabled: true }
      this.grants[id] = grant
      const tool: Registered = {
        id, serverId, server, source, name, originalName: spec.name, description: spec.description ?? '',
        inputSchema: spec.inputSchema, invoke, ...grant, valid: () => false,
      }
      try { tool.valid = validator(spec.inputSchema) }
      catch { tool.error = 'Invalid or unsupported JSON Schema'; tool.enabled = false }
      tools.push(tool)
    }
    for (const key of Object.keys(this.grants)) {
      if (key.startsWith(serverId + ':') && !tools.some(t => t.id === key)) delete this.grants[key]
    }
    for (const tool of tools) this.entries.set(tool.name, tool)
    this.persist()
    return tools
  }
  set(tool: Registered, enabled: boolean, permission: ToolView['permission']) {
    check(this.entries.get(tool.name) === tool && !tool.error, 'Tool changed or unavailable. Refresh first.')
    check(typeof enabled === 'boolean' && ['allow','deny','ask'].includes(permission))
    const grant={version:tool.version,permission,enabled}
    const newer = { ...tool, ...grant }
    this.grants[tool.id] = grant
    this.persist()
    this.entries.set(tool.name, newer)
    return newer
  }
  available() {
    return [...this.entries.values()].filter(t => t.enabled && !t.error && t.permission !== 'deny')
      .sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  }
  definition(t: Registered): Definition {
    return { type: 'function', function: { name: t.name, description: `${t.server}: ${t.description}`, parameters: t.inputSchema } }
  }
  dispatch(t: Registered, args: Record<string,unknown>, approved: boolean, signal: AbortSignal, timeoutMs: number, prepared?: Prepared) {
    signal.throwIfAborted()
    check(this.entries.get(t.name) === t && t.enabled && !t.error && t.valid(args)
      && (t.permission === 'allow' || (approved && t.permission === 'ask')), 'Permission or definition changed.')
    return (prepared?.invoke ?? t.invoke)(t.originalName, args, signal, timeoutMs)
  }
}
