import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import type { BuiltinsView, Permission } from './agentTypes'
import './builtins.css'

type Scope = BuiltinsView['scopes'][number]
type Search = BuiltinsView['search']
type Provider = Search['primary']
type Operation =
  | { action: 'group'; id: string; enabled: boolean }
  | { action: 'tool'; name: string; permission: Permission }
  | { action: 'scopes'; scopes: Scope[] }
  | { action: 'profile'; profile: BuiltinsView['profile'] }
  | { action: 'search'; primary: Provider; fallback: Search['fallback']; key?: string }
  | { action: 'test'; provider: Provider }

const providers: Record<Provider, string> = { exa: 'Exa', tinyfish: 'TinyFish' }
const permissions: Record<Permission, string> = { ask: 'Ask', allow: 'Allow', deny: 'Deny' }
const scopeModes: Record<Scope['mode'], string> = { full: 'Read and write', read: 'Read only', ask: 'Ask', deny: 'Deny' }
const runWarning = 'Changing settings cancels any current run.'

function useBuiltins() {
  const [view, setView] = useState<BuiltinsView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const working = useRef(false)
  const mounted = useRef(false)

  async function load() {
    if (working.current) return
    working.current = true
    setError('')
    try {
      const next = await api<BuiltinsView>('builtins')
      if (mounted.current) setView(next)
    } catch {
      if (mounted.current) setError('Couldn’t load built-in settings.')
    } finally {
      working.current = false
    }
  }

  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [])

  async function apply(operation: Operation) {
    if (!view || working.current) return false
    working.current = true
    setBusy(true)
    setError('')
    setNotice('')
    const body = { revision: view.revision, ...operation }
    try {
      if (operation.action === 'test') {
        await api<{ message: string }>('builtins', body)
        const next = await api<BuiltinsView>('builtins')
        if (mounted.current) {
          setView(next)
          setNotice(`${providers[operation.provider]} test passed.`)
        }
      } else {
        const next = await api<BuiltinsView>('builtins', body)
        if (mounted.current) setView(next)
      }
      return true
    } catch (cause) {
      // Keep provider errors out of the UI: upstream responses can include secrets.
      const safeFailure = cause instanceof Error && /^(Exa|TinyFish) (authentication failed|rate limit reached|search timed out|is temporarily unavailable|search credits are unavailable)\.$/.test(cause.message)
      const message = safeFailure ? cause.message : operation.action === 'test'
        ? `Couldn’t complete the ${providers[operation.provider]} test or refresh its status.`
        : operation.action === 'search' ? 'Couldn’t save web search settings.'
        : cause instanceof Error ? cause.message : 'Couldn’t save built-in settings.'
      if (mounted.current) setError(message)
      try {
        const next = await api<BuiltinsView>('builtins')
        if (mounted.current) setView(next)
      } catch { /* Preserve the original error. */ }
      return false
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return { view, busy, error, notice, load, apply }
}

function Status({ view, busy, error, notice, load }: ReturnType<typeof useBuiltins>) {
  return <>
    {busy && <small role="status">Working…</small>}
    {notice && <small role="status">{notice}</small>}
    {error && <small className="builtin-error" role="alert">{error}</small>}
    {!view && (error ? <button type="button" onClick={() => void load()}>Retry</button>
      : <small role="status">Loading…</small>)}
  </>
}

function Scopes({ scopes, busy, save }: {
  scopes: Scope[]
  busy: boolean
  save: (scopes: Scope[]) => Promise<boolean>
}) {
  const [editor, setEditor] = useState<{ original: Scope | undefined; draft: Scope }>()
  const [error, setError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const returnFocus = useRef(false)

  useEffect(() => {
    if (!editor && returnFocus.current) {
      returnFocus.current = false
      heading.current?.focus()
    }
  }, [editor])

  function edit(scope?: Scope) {
    setError('')
    setEditor({ original: scope, draft: scope ?? { path: '', name: '', mode: 'ask', enabled: true } })
    returnFocus.current = true
  }

  async function saveScope(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editor) return
    const { original, draft } = editor
    const path = draft.path.trim()
    const name = draft.name?.trim()
    if (!path) return setError('Enter a path.')
    if (original && !scopes.some(scope => scope.path === original.path && scope.name === original.name &&
      scope.mode === original.mode && scope.enabled === original.enabled)) {
      return setError('This scope changed. Cancel and reopen it to edit the latest version.')
    }
    if (scopes.some(scope => scope.path === path && scope.path !== original?.path)) {
      return setError('A scope for this path already exists.')
    }
    const updated = { ...draft, path, name: name || undefined }
    const next = original ? scopes.map(scope => scope.path === original.path ? updated : scope) : [...scopes, updated]
    setError('')
    if (await save(next)) setEditor(undefined)
  }

  return <div className="builtin-subsection">
    <h4 ref={heading} tabIndex={-1}>Filesystem scopes</h4>
    <small>Where rules overlap, the strictest permission wins. Protected paths always require approval or are denied.</small>
    {scopes.length === 0 && <small>No custom scopes.</small>}
    {scopes.map(scope => <div className="builtin-row" key={scope.path}>
      <div>
        <span>{scope.name || scope.path}</span>
        <small>{scope.name && <>{scope.path} · </>}{scopeModes[scope.mode]}{!scope.enabled && ' · Disabled'}</small>
      </div>
      <div className="builtin-actions">
        <button type="button" disabled={busy || !!editor} onClick={() => edit(scope)} aria-label={`Edit scope ${scope.name || scope.path}`}>Edit</button>
        <button type="button" disabled={busy || !!editor} aria-label={`Remove scope ${scope.name || scope.path}`} onClick={() => {
          if (window.confirm(`Remove the scope for ${scope.path}?`)) void save(scopes.filter(item => item.path !== scope.path))
        }}>Remove</button>
      </div>
    </div>)}
    {editor ? <form onSubmit={saveScope}>
      <fieldset disabled={busy}>
        <h5>{editor.original ? 'Edit scope' : 'Add scope'}</h5>
        <label>Path<input required maxLength={2048} autoFocus spellCheck={false} autoComplete="off" placeholder="/path/to/folder" value={editor.draft.path}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, path: e.target.value } })}/></label>
        <label>Name<input maxLength={100} placeholder="Optional" value={editor.draft.name ?? ''}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, name: e.target.value } })}/></label>
        <label>Access<select value={editor.draft.mode}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, mode: e.target.value as Scope['mode'] } })}>
          {Object.entries(scopeModes).map(([mode, text]) => <option key={mode} value={mode}>{text}</option>)}
        </select></label>
        <label>Enabled<input type="checkbox" checked={editor.draft.enabled}
          onChange={e => setEditor({ ...editor, draft: { ...editor.draft, enabled: e.target.checked } })}/></label>
        {error && <small className="builtin-error" role="alert">{error}</small>}
        <div className="builtin-actions">
          <button type="submit">Save scope</button>
          <button type="button" onClick={() => setEditor(undefined)}>Cancel</button>
        </div>
      </fieldset>
    </form> : <button type="button" disabled={busy} onClick={() => edit()}>+ Add scope</button>}
  </div>
}

export function BuiltinCapabilities() {
  const state = useBuiltins()
  const { view, busy, apply } = state
  return <section className="builtin-settings">
    <h3>Built-in tools</h3>
    <small>{runWarning}</small>
    <Status {...state}/>
    {view && <>
      <fieldset disabled={busy}>
        {view.groups.map(group => <details className="builtin-group" key={group.id}>
          <summary>{group.name} <small>{group.enabled ? 'Enabled' : 'Disabled'} · {group.tools.length} {group.tools.length === 1 ? 'tool' : 'tools'}</small></summary>
          {group.status && <small>{group.status}</small>}
          <label>Enable {group.name}<input type="checkbox" checked={group.enabled}
            onChange={e => void apply({ action: 'group', id: group.id, enabled: e.target.checked })}/></label>
          {group.tools.map(tool => <label key={tool.name}>{tool.name}
            <select aria-label={`Permission for ${tool.name}`} value={tool.permission}
              onChange={e => void apply({ action: 'tool', name: tool.name, permission: e.target.value as Permission })}>
              {Object.entries(permissions).map(([permission, text]) => <option key={permission} value={permission}>{text}</option>)}
            </select>
          </label>)}
        </details>)}
        <div className="builtin-subsection">
          <h4>Execution</h4>
          <label>Sandbox profile<select value={view.profile}
            onChange={e => void apply({ action: 'profile', profile: e.target.value as BuiltinsView['profile'] })}>
            <option value="workspace">Workspace</option>
            <option value="read">Read only</option>
          </select></label>
          <small>Workspace: {view.workspace}</small>
          <small>Offline. Commands see a snapshot of the selected directory. Protected files are excluded.</small>
          <details className="builtin-group">
            <summary>Sandbox diagnostics <small>{view.sandbox.available ? 'Available' : 'Unavailable'}</small></summary>
            {view.sandbox.detail && <small>{view.sandbox.detail}</small>}
            {view.sandbox.version && <small>Version: {view.sandbox.version}</small>}
            {view.sandbox.limits && <small>Limits: {view.sandbox.limits}</small>}
          </details>
        </div>
      </fieldset>
      <Scopes scopes={view.scopes} busy={busy} save={scopes => apply({ action: 'scopes', scopes })}/>
    </>}
  </section>
}

function SearchEditor({ search, busy, apply }: { search: Search; busy: boolean; apply: ReturnType<typeof useBuiltins>['apply'] }) {
  const [draft, setDraft] = useState<Pick<Search, 'primary' | 'fallback'>>()
  const [key, setKey] = useState('')
  const { primary, fallback } = draft ?? search
  const dirty = primary !== search.primary || fallback !== search.fallback || !!key.trim()

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!dirty) return
    const value = key.trim()
    if (await apply({ action: 'search', primary, fallback, ...(value ? { key: value } : {}) })) {
      setDraft(undefined)
      setKey('')
    }
  }

  return <form onSubmit={save}>
    <fieldset disabled={busy}>
      <label>Primary provider<select value={primary} onChange={e => {
        const next = e.target.value as Provider
        setDraft({ primary: next, fallback: fallback === next ? 'none' : fallback })
      }}>
        {Object.entries(providers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Fallback provider<select value={fallback}
        onChange={e => setDraft({ primary, fallback: e.target.value as Search['fallback'] })}>
        <option value="none">None</option>
        {Object.entries(providers).filter(([id]) => id !== primary)
          .map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>TinyFish API key<input type="password" autoComplete="new-password" maxLength={512} placeholder="Leave blank to keep saved key"
        value={key} onChange={e => setKey(e.target.value)}/></label>
      <small>Exa needs no key. TinyFish: {search.configured ? 'Configured' : 'Not configured'} · {search.tested ? 'Tested' : 'Not tested'}</small>
      <div className="builtin-actions">
        <button type="submit" disabled={!dirty}>Save search settings</button>
        <button type="button" disabled={dirty || !search.configured} onClick={() => {
          if (window.confirm('Clear the saved TinyFish key?')) {
            void apply({ action: 'search', primary: search.primary, fallback: search.fallback, key: '' })
          }
        }}>Clear saved key</button>
        <button type="button" disabled={dirty} onClick={() => void apply({ action: 'test', provider: 'exa' })}>Test Exa</button>
        <button type="button" disabled={dirty || !search.configured}
          onClick={() => void apply({ action: 'test', provider: 'tinyfish' })}>Test TinyFish</button>
      </div>
    </fieldset>
  </form>
}

export function WebSearchSettings() {
  const state = useBuiltins()
  const { view, busy, apply } = state
  return <section className="builtin-settings">
    <h3>Web search</h3>
    <small>Search queries are shared with the selected provider, including the fallback if used. Searches and connection tests may incur charges.</small>
    <small>Changing search settings or testing a provider cancels any current run.</small>
    {view && <SearchEditor search={view.search} busy={busy} apply={apply}/>}
    <Status {...state}/>
  </section>
}
