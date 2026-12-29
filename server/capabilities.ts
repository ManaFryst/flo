import { defaults, type CapabilitiesState, type Limits, type ServerView, type ToolView } from '../src/agentTypes.ts'
import { connectMcp, validateConfig, type McpConfig } from './mcp.ts'
import { check, Files, PublicError } from './persistence.ts'
import { canonical, Registry, type Grant } from './registry.ts'

type Saved = { config: McpConfig; confirmed: boolean; specs: ToolView[]; revision: string }
type Connection = Awaited<ReturnType<typeof connectMcp>>
type State = { servers: Saved[]; limits: Limits; grants: Record<string, Grant> }
const maxima: Limits = { iterations: 100, calls: 200, toolSeconds: 600, activeSeconds: 3600, resultBytes: 131072, repeats: 20 }

export class Capabilities {
  files: Files
  state: State
  registry: Registry
  live = new Map<string, Connection>()
  errors = new Map<string, string>()
  connecting = new Set<string>()
  refreshing = new Map<string, number>()
  stopping = false

  constructor(files: Files) {
    this.files = files
    this.state = files.read<State>('servers', { servers: [], limits: { ...defaults }, grants: {} })
    this.registry = new Registry(this.state.grants, () => this.persist())
  }
  persist() { this.files.save('servers', this.state) }
  secrets() {
    return this.state.servers.flatMap(({ config: c }) =>
      [c.token || '', ...Object.values(c.env ?? {}), ...Object.values(c.headers ?? {})]).filter(Boolean)
  }
  view(): CapabilitiesState {
    const servers = this.state.servers.map(({ config, confirmed, specs, revision }): ServerView => {
      const { id, name, enabled, transport, args, cwd, command, url, timeout, token, env, headers } = config
      const error = this.errors.get(id)
      return { id, name, enabled, transport, args, cwd, command, url, timeout, confirmed, error, revision,
        hasSecrets: !!(token || Object.keys(env ?? {}).length || Object.keys(headers ?? {}).length),
        status: this.connecting.has(id) ? 'connecting' : error ? 'error' : this.live.has(id) ? 'connected' : 'disconnected',
        tools: specs.map(t => {
          const grant = this.state.grants[t.id]
          return { ...t, readOnly:grant?.readOnly===true, enabled: !t.error && !!grant?.enabled, permission: grant?.permission ?? 'ask' }
        }),
      }
    })
    return { servers, limits: this.state.limits }
  }
  async disconnect(id: string) {
    this.registry.detach(id)
    const connection = this.live.get(id)
    this.live.delete(id)
    this.errors.delete(id)
    await connection?.close().catch(() => {})
  }
  async refresh(entry: Saved, connection: Connection) {
    const { id, name } = entry.config
    const revision = (this.refreshing.get(id) ?? 0) + 1
    this.refreshing.set(id, revision)
    this.registry.detach(id)
    try {
      const specs = await connection.list()
      if (this.live.get(id) !== connection || this.refreshing.get(id) !== revision) return
      check(specs.length <= 1000 && Buffer.byteLength(JSON.stringify(specs)) <= 2_000_000)
      const metadata = JSON.stringify(specs)
      check(!this.secrets().some(secret => secret.length >= 4 && metadata.includes(secret)))
      const tools = this.registry.attach(id, name, specs, (...args) => connection.call(...args))
      entry.revision = crypto.randomUUID()
      entry.specs = tools.map(({ id, originalName, description, inputSchema, enabled, permission, error }) =>
        ({ id, originalName, description, inputSchema, enabled, permission, error }))
      this.errors.delete(id)
      this.persist()
    } catch {
      if (this.live.get(id) !== connection || this.refreshing.get(id) !== revision) return
      await this.disconnect(id)
      this.errors.set(id, 'Tool discovery failed. Check the server and its tool definitions.')
    }
  }
  async connect(entry: Saved, confirm: boolean) {
    const c = entry.config
    check(c.enabled, 'Enable the server first.')
    check(c.transport !== 'stdio' || entry.confirmed || confirm, 'Explicit confirmation required before launching a process.')
    if (c.transport === 'stdio') { entry.confirmed = true; this.persist() }
    this.connecting.add(c.id)
    await this.disconnect(c.id)
    let connection: Connection | undefined
    try {
      connection = await connectMcp(c, () => {
        if (connection && this.live.get(c.id) === connection) void this.refresh(entry, connection)
      }, () => {
        if (connection && this.live.get(c.id) === connection) {
          this.live.delete(c.id)
          this.registry.detach(c.id)
          this.errors.set(c.id, 'Server disconnected. Reconnect to use its tools.')
        }
      })
      if (this.stopping) { await connection.close(); return }
      this.live.set(c.id, connection)
      await this.refresh(entry, connection)
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      this.errors.set(c.id, /auth|oauth|401|403/i.test(message) ? 'Authentication failed. Check credentials; interactive OAuth is unsupported.'
        : /timeout|timed out/i.test(message) ? 'Connection timed out.' : 'Connection failed. Check the command or endpoint and access.')
    } finally { this.connecting.delete(c.id) }
  }
  async save(input: McpConfig & {revision?: string}) {
    check(input && typeof input === 'object')
    const old = this.state.servers.find(s => s.config.id === input.id)
    check(old || !input.id, 'Unknown server.')
    if (old) check(old.revision === input.revision, 'Server changed. Reopen the editor.')
    if (old) check(!this.connecting.has(old.config.id), 'Connection in progress.')
    const id = old?.config.id ?? crypto.randomUUID()
    const { name, transport, command, args, cwd, url, timeout, enabled } = input
    const target = (c: McpConfig) => canonical([c.transport, c.command, c.args, c.cwd, c.url])
    const retained = old && target(old.config) === target(input) ? old.config : undefined
    const config: McpConfig = { id, name, transport, timeout, enabled,
      ...(transport === 'stdio' ? { command, args, cwd, env: input.env ?? retained?.env }
        : { url, token: input.token === '' ? undefined : input.token ?? retained?.token, headers: input.headers ?? retained?.headers }),
    }
    try { validateConfig(config) }
    catch { throw new PublicError('Invalid server configuration. Check transport, arguments, URL, headers and timeout.') }
    const saved: Saved = { config, confirmed: false, specs: [], revision: crypto.randomUUID() }
    if (old) {
      const changed = canonical({ ...old.config, enabled }) !== canonical(config)
      if (changed || !enabled) await this.disconnect(id)
      if (changed) this.clearGrants(id)
      else { saved.confirmed = old.confirmed; saved.specs = old.specs }
      Object.assign(old, saved)
    } else this.state.servers.push(saved)
    this.persist()
  }
  clearGrants(id: string) {
    for (const key of Object.keys(this.state.grants)) if (key.startsWith(id + ':')) delete this.state.grants[key]
  }
  async change(data: Record<string, unknown>) {
    const { action, id, enabled } = data
    if (action === 'save') return this.save(data.config as McpConfig)
    if (action === 'limits') {
      const limits = data.limits as Limits
      const next = { ...defaults }
      for (const key of Object.keys(maxima) as (keyof Limits)[]) {
        check(Number.isInteger(limits?.[key]) && limits[key] >= (key === 'resultBytes' ? 1024 : 1)
          && limits[key] <= maxima[key], `Invalid limit: ${key}`)
        next[key] = limits[key]
      }
      this.state.limits = next
      this.persist()
      return
    }
    const entry = this.state.servers.find(s => s.config.id === id)
    check(entry && typeof id === 'string', 'Unknown server.')
    if (action === 'tool' || ['connect','test','reconnect'].includes(String(action))) {
      check(entry.revision === data.revision, 'Server or tools changed. Refresh and try again.')
    }
    check(!this.connecting.has(id), 'Connection in progress.')
    switch (action) {
      case 'remove':
        await this.disconnect(id)
        this.clearGrants(id)
        this.state.servers = this.state.servers.filter(s => s !== entry)
        break
      case 'enable':
        check(typeof enabled === 'boolean')
        entry.config.enabled = enabled
        if (!enabled) await this.disconnect(id)
        break
      case 'test': case 'connect': case 'reconnect':
        return this.connect(entry, data.confirmLaunch === true)
      case 'disconnect': return this.disconnect(id)
      case 'refresh': {
        const connection = this.live.get(id)
        check(connection, 'Connect first.')
        return this.refresh(entry, connection)
      }
      case 'tool': {
        const tool = [...this.registry.entries.values()].find(t => t.serverId === id && t.id === data.toolId)
        check(tool && typeof enabled === 'boolean', 'Connect to manage this tool.')
        check(data.readOnly===undefined || typeof data.readOnly==='boolean')
        this.registry.set(tool, enabled, data.permission as ToolView['permission'],data.readOnly)
        break
      }
      default: throw new PublicError('Unknown action.')
    }
    this.persist()
  }
  async close() {
    this.stopping = true
    await Promise.all([...this.live.keys()].map(id => this.disconnect(id)))
  }
}
