import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import type { CapabilitiesState, Limits, ServerView } from './agentTypes'
import { BuiltinCapabilities } from './Builtins'
import './capabilities.css'

type ServerConfig = Pick<ServerView, 'name' | 'transport' | 'command' | 'args' | 'cwd' | 'url' | 'enabled' | 'timeout'>
  & { id?: string; revision?: string; env?: Record<string, string>; headers?: Record<string, string>; token?: string }
type ConnectionAction = 'connect' | 'reconnect' | 'disconnect' | 'test' | 'refresh'
type Operation =
  | { action: 'save'; config: ServerConfig }
  | { action: ConnectionAction; id: string; revision: string; confirmLaunch?: boolean }
  | { action: 'remove'; id: string }
  | { action: 'enable'; id: string; enabled: boolean }
  | { action: 'tool'; id: string; revision: string; toolId: string; enabled: boolean; readOnly?:boolean; permission: ServerView['tools'][number]['permission'] }
  | { action: 'limits'; limits: Limits }
type Apply = (operation: Operation) => Promise<CapabilitiesState | undefined>

const limitFields: [keyof Limits, string, number, number][] = [
  ['iterations', 'Iterations', 1, 100],
  ['calls', 'Tool calls', 1, 200],
  ['toolSeconds', 'Time per tool (seconds)', 1, 600],
  ['activeSeconds', 'Active time (seconds)', 1, 3600],
  ['resultBytes', 'Tool result size (bytes)', 1024, 131072],
  ['repeats', 'Repeated calls', 1, 20],
]

const statusLabels: Record<ServerView['status'], string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  disconnected: 'Disconnected',
  error: 'Connection error',
}

function parseJson(text: string, label: string): unknown {
  try { return JSON.parse(text) }
  catch { throw new Error(`${label} must be valid JSON.`) }
}

function parseArgs(text: string): string[] {
  const value = parseJson(text || '[]', 'Arguments')
  if (!Array.isArray(value) || value.some(arg => typeof arg !== 'string')) {
    throw new Error('Arguments must be a JSON array of strings.')
  }
  return value
}

function parseSecrets(text: string, label: string): Record<string, string> {
  const value = parseJson(text, label)
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.values(value).some(secret => typeof secret !== 'string')) {
    throw new Error(`${label} must be a JSON object with string values.`)
  }
  return value as Record<string, string>
}

function ServerEditor({ initial, busy, apply, close }: {
  initial: ServerView | null
  busy: boolean
  apply: Apply
  close: () => void
}) {
  const [draft, setDraft] = useState({
    name: initial?.name ?? '',
    transport: initial?.transport ?? 'stdio',
    command: initial?.command ?? '',
    args: JSON.stringify(initial?.args ?? []),
    cwd: initial?.cwd ?? '',
    url: initial?.url ?? '',
    enabled: initial?.enabled ?? true,
    timeout: String(initial?.timeout ?? 30),
  })
  const [env, setEnv] = useState('')
  const [headers, setHeaders] = useState('')
  const [token, setToken] = useState('')
  const [clearSecrets, setClearSecrets] = useState(false)
  const [error, setError] = useState('')
  const stdio = draft.transport === 'stdio'

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const config: ServerConfig = {
      id: initial?.id,
      revision: initial?.revision,
      name: draft.name.trim(),
      transport: draft.transport,
      enabled: draft.enabled,
      timeout: Number(draft.timeout),
    }
    try {
      if (!config.name) throw new Error('Enter a server name.')
      if (stdio) {
        if (!draft.command.trim()) throw new Error('Enter a command.')
        config.command = draft.command
        const args = parseArgs(draft.args.trim())
        config.args = args.length || initial?.args ? args : undefined
        config.cwd = draft.cwd.trim() ? draft.cwd : undefined
      } else {
        const url = new URL(draft.url.trim())
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          throw new Error('Use an HTTP or HTTPS endpoint.')
        }
        config.url = draft.url.trim()
      }

      if (stdio) {
        if (clearSecrets) config.env = {}
        else if (env.trim()) config.env = parseSecrets(env.trim(), 'Environment variables')
      } else {
        if (clearSecrets) {
          config.headers = {}
          config.token = ''
        } else {
          if (headers.trim()) config.headers = parseSecrets(headers.trim(), 'Headers')
          if (token.trim()) config.token = token.trim()
        }
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      return
    }
    if (await apply({ action: 'save', config })) close()
  }

  return <>
    <h3>{initial ? 'Edit MCP server' : 'Add MCP server'}</h3>
    <form onSubmit={save}>
      <fieldset disabled={busy}>
        <label>Name<input required value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
        <label>Transport
          <select value={draft.transport} onChange={e => {
            setEnv('')
            setHeaders('')
            setToken('')
            setDraft({ ...draft, transport: e.target.value === 'stdio' ? 'stdio' : 'http' })
          }}>
            <option value="stdio">Local command (stdio)</option>
            <option value="http">HTTP</option>
          </select>
        </label>
        {stdio ? <>
          <label>Command<input required spellCheck={false} value={draft.command} placeholder="Executable"
            onChange={e => { setEnv(''); setDraft({ ...draft, command: e.target.value }) }}/></label>
          <label>Arguments (JSON)<textarea rows={2} spellCheck={false} value={draft.args}
            onChange={e => { setEnv(''); setDraft({ ...draft, args: e.target.value }) }}/></label>
          <label>Working directory<input spellCheck={false} value={draft.cwd} placeholder="Optional"
            onChange={e => { setEnv(''); setDraft({ ...draft, cwd: e.target.value }) }}/></label>
        </> : <label>Endpoint URL<input required type="url" spellCheck={false} value={draft.url} placeholder="https://example.com/mcp"
          onChange={e => { setToken(''); setHeaders(''); setDraft({ ...draft, url: e.target.value }) }}/></label>}
        <label>Timeout (seconds)<input required type="number" min="0.001" step="any" value={draft.timeout}
          onChange={e => setDraft({ ...draft, timeout: e.target.value })}/></label>
        <label>Enabled<input type="checkbox" checked={draft.enabled}
          onChange={e => setDraft({ ...draft, enabled: e.target.checked })}/></label>
        {initial?.hasSecrets && <>
          <small>Leave secret fields blank to keep stored values. Changing the connection target clears stored values you don’t reenter.</small>
          <label>Clear saved secrets<input type="checkbox" checked={clearSecrets} onChange={e => setClearSecrets(e.target.checked)}/></label>
        </>}
        {!clearSecrets && (stdio
          ? <label>Environment variables (JSON)<textarea rows={2} spellCheck={false} autoComplete="off" value={env}
            placeholder="Optional · JSON object" onChange={e => setEnv(e.target.value)}/></label>
          : <>
            <label>Headers (JSON)<textarea rows={2} spellCheck={false} autoComplete="off" value={headers}
              placeholder="Optional · JSON object" onChange={e => setHeaders(e.target.value)}/></label>
            <label>Bearer token<input type="password" autoComplete="off" value={token} placeholder="Optional"
              onChange={e => setToken(e.target.value)}/></label>
          </>)}
        {error && <small className="cap-error" role="alert">{error}</small>}
        <div className="tools">
          <button type="submit">Save server</button>
          <button type="button" onClick={close}>Cancel</button>
        </div>
      </fieldset>
    </form>
  </>
}

function ServerRow({ server, busy, apply, edit }: { server: ServerView; busy: boolean; apply: Apply; edit: () => void }) {
  const { id, name, transport, command, args, cwd, enabled, confirmed, status, error, tools } = server
  const connected = status === 'connected'
  const connecting = status === 'connecting'
  const launch = [command, ...(args ?? [])].map(part => JSON.stringify(part)).join(' ')

  function connection(action: ConnectionAction) {
    const needsConfirmation = transport === 'stdio' && !confirmed &&
      (action === 'connect' || action === 'reconnect' || action === 'test')
    if (needsConfirmation && !window.confirm(`Allow ${name} to launch this local command?\n\n${launch}${cwd ? `\n\nWorking directory: ${cwd}` : ''}`)) return
    void apply({ action, id, revision: server.revision, ...(needsConfirmation ? { confirmLaunch: true } : {}) })
  }

  return <article className="cap-server">
    <div className="cap-server-title">
      <h4>{name}</h4>
      <small role="status">{!enabled && 'Disabled · '}{statusLabels[status]}</small>
    </div>
    <small>{transport === 'stdio' ? `stdio · ${launch}` : `HTTP · ${server.url ?? ''}`}</small>
    {error && <small className="cap-error">{error}</small>}
    <fieldset disabled={busy}>
      <div className="tools cap-operations">
        {connected || connecting
          ? <button disabled={connecting} onClick={() => connection('disconnect')}>Disconnect</button>
          : <button disabled={!enabled} onClick={() => connection('connect')}>Connect</button>}
        <button disabled={!enabled || connecting} onClick={() => connection('reconnect')}>Reconnect</button>
        <button disabled={!enabled || connecting} onClick={() => connection('test')}>Test connection</button>
        <button disabled={!enabled || !connected} onClick={() => connection('refresh')}>Refresh tools</button>
        <button disabled={connecting} onClick={() => void apply({ action: 'enable', id, enabled: !enabled })}>{enabled ? 'Disable' : 'Enable'}</button>
        <button disabled={connecting} onClick={edit}>Edit</button>
        <button disabled={connecting} onClick={() => {
          if (window.confirm(`Remove ${name} and its saved secrets?`)) void apply({ action: 'remove', id })
        }}>Remove</button>
      </div>
      {tools.length > 0 ? <details className="cap-tool-list">
        <summary>{tools.length} {tools.length === 1 ? 'tool' : 'tools'}</summary>
        {tools.map(tool => <div className="cap-tool" key={tool.id}>
          <div>
            <strong>{tool.originalName}</strong>
            {tool.description && <small>{tool.description}</small>}
            {tool.error && <small className="cap-error">{tool.error}</small>}
          </div>
          <div className="cap-tool-controls">
            <label title="Only mark tools you trust to make no changes. This allows Chat and Plan to use them.">
              <input type="checkbox" disabled={!connected || !!tool.error} checked={!!tool.readOnly}
                aria-label={`Mark ${tool.originalName} read-only`} onChange={e=>void apply({action:'tool',id,
                  revision:server.revision,toolId:tool.id,permission:tool.permission,enabled:tool.enabled,readOnly:e.target.checked})}/>
              Read-only · Chat &amp; Plan
            </label>
            <label><input type="checkbox" disabled={!connected || !!tool.error} aria-label={`Enable ${tool.originalName}`} checked={tool.enabled}
              onChange={e => void apply({ action: 'tool', id, revision: server.revision, toolId: tool.id, permission: tool.permission, enabled: e.target.checked })}/> Enabled</label>
            <select disabled={!connected || !!tool.error} aria-label={`Permission for ${tool.originalName}`} value={tool.permission} onChange={e => {
              const value = e.target.value
              if (value === 'ask' || value === 'allow' || value === 'deny') {
                void apply({ action: 'tool', id, revision: server.revision, toolId: tool.id, permission: value, enabled: tool.enabled })
              }
            }}>
              <option value="ask">Ask</option>
              <option value="allow">Allow</option>
              <option value="deny">Deny</option>
            </select>
          </div>
        </div>)}
      </details> : connected && <small>No tools available.</small>}
    </fieldset>
  </article>
}

function LimitsForm({ limits, busy, apply }: { limits: Limits; busy: boolean; apply: Apply }) {
  const [draft, setDraft] = useState<Partial<Record<keyof Limits, string>>>({})
  const dirty = limitFields.some(([key]) => draft[key] !== undefined && Number(draft[key]) !== limits[key])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const changed = { ...limits }
    for (const [key] of limitFields) {
      const value = draft[key]
      if (value !== undefined) changed[key] = Number(value)
    }
    if (await apply({ action: 'limits', limits: changed })) setDraft({})
  }

  return <section>
    <h3>Limits</h3>
    <form onSubmit={save}>
      <fieldset disabled={busy}>
        {limitFields.map(([key, label, min, max]) => <label key={key}>{label}
          <input type="number" required min={min} max={max} value={draft[key] ?? limits[key]}
            onChange={e => setDraft({ ...draft, [key]: e.target.value })}/>
        </label>)}
        <div className="tools">
          <button type="submit" disabled={!dirty}>Save limits</button>
          {Object.keys(draft).length > 0 && <button type="button" onClick={() => setDraft({})}>Discard changes</button>}
        </div>
      </fieldset>
    </form>
  </section>
}

export default function Capabilities() {
  const [state, setState] = useState<CapabilitiesState>()
  const [editor, setEditor] = useState<ServerView | null>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const sheet = useRef<HTMLDivElement>(null)
  const mounted = useRef(false)
  const working = useRef(false)
  const revision = useRef(0)

  useEffect(() => {
    mounted.current = true
    let active = true
    let fetching = false
    async function poll() {
      if (fetching) return
      fetching = true
      const at = revision.current
      try {
        const next = await api<CapabilitiesState>('capabilities')
        if (active && at === revision.current) {
          setState(next)
          setPollError('')
        }
      } catch (error) {
        if (active && at === revision.current) setPollError(error instanceof Error ? error.message : String(error))
      } finally {
        fetching = false
      }
    }
    void poll()
    const interval = window.setInterval(poll, 3000)
    return () => {
      active = false
      mounted.current = false
      window.clearInterval(interval)
    }
  }, [])

  useEffect(() => { if (sheet.current) sheet.current.scrollTop = 0 }, [editor])

  const apply: Apply = async operation => {
    if (working.current) return
    working.current = true
    revision.current++
    setPending(true)
    setError('')
    try {
      const next = await api<CapabilitiesState>('capabilities', operation)
      if (mounted.current) {
        setState(next)
        setPollError('')
        return next
      }
    } catch (error) {
      if (mounted.current) setError(error instanceof Error ? error.message : String(error))
    } finally {
      revision.current++
      working.current = false
      if (mounted.current) setPending(false)
    }
  }

  function edit(server?: ServerView | null) {
    setError('')
    setEditor(server)
  }

  return <div className="sheet capabilities" ref={sheet}>
    <h2>Capabilities</h2>
    {(pending || error || pollError) && <div className="cap-requests">
      {pending && <small role="status">Working…</small>}
      {error && <small role="alert" className="cap-error">{error}</small>}
      {pollError && <small role="alert" className="cap-error">Couldn’t load capabilities: {pollError}</small>}
    </div>}
    {!state && !pollError && <small role="status">Loading…</small>}
    {editor === undefined && <BuiltinCapabilities/>}
    {state && <>
      <section>
        {editor !== undefined
          ? <ServerEditor initial={editor} busy={pending} apply={apply} close={() => edit()}/>
          : <>
            <h3>MCP servers</h3>
            {state.servers.length === 0 && <small>No MCP servers configured.</small>}
            {state.servers.map(server => <ServerRow key={server.id} {...{ server, apply }}
              busy={pending} edit={() => edit(server)}/>)}
            <button disabled={pending} onClick={() => edit(null)}>+ Add server</button>
          </>}
      </section>
      <LimitsForm limits={state.limits} busy={pending} apply={apply}/>
    </>}
  </div>
}
