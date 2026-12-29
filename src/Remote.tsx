import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { api, endpoint } from './api'
import { Copy } from './Copy'
import type { Provider } from './domain'
import type { RemoteView } from './remoteTypes'
import { credentials } from './storage'
import {agentModes,type AgentMode} from './modes'
import './remote.css'

type Operation =
  | { action: 'modes'; allowedModes:AgentMode[] }
  | { action: 'enable' | 'disable' | 'restart'; port: number }
  | { action: 'device'; id: string; approved: boolean }
  | { action: 'code' | 'revoke' | 'unshare'; id: string }
  | { action: 'share'; provider: Provider; key: string }

export function remoteMode() {
  return document.querySelector<HTMLMetaElement>('meta[name="flo-remote"]')?.content
}

function useRemote() {
  const [view, setView] = useState<RemoteView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const working = useRef(false)
  const mounted = useRef(false)

  async function request(operation?: Operation) {
    if (working.current || (operation && !view)) return
    working.current = true
    setBusy(true)
    setError('')
    try {
      const next = await api<RemoteView>('remote', operation && { revision: view?.revision, ...operation })
      if (mounted.current) setView(next)
      return next
    } catch (cause) {
      if (mounted.current) setError(operation?.action === 'share'
        ? 'Couldn’t share this provider.'
        : cause instanceof Error ? cause.message : 'Couldn’t request remote settings.')
      if (operation) {
        try {
          const latest = await api<RemoteView>('remote')
          if (mounted.current) setView(latest)
        } catch { /* Keep the original error. */ }
      }
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void request()
    return () => { mounted.current = false }
  }, [])

  return { view, busy, error, request }
}

function Device({ peer, connected, live, request, generate }: {
  peer: RemoteView['peers'][number]
  connected: boolean
  live: boolean
  request: ReturnType<typeof useRemote>['request']
  generate: () => void
}) {
  const { id, name, dns, os, ips, online, approved, last, sessions } = peer
  const label = name || dns || id
  const lastSeen = last && new Date(last)
  return <div className="remote-device">
    <div>
      {label}
      <small>{[online ? 'Online' : 'Offline', os, `${sessions} ${sessions === 1 ? 'session' : 'sessions'}`].filter(Boolean).join(' · ')}</small>
      {dns && dns !== label && <small>{dns}</small>}
      {ips.length > 0 && <small>{ips.join(', ')}</small>}
      {lastSeen && <small>Last seen: {Number.isNaN(lastSeen.getTime())
        ? last : <time dateTime={last}>{lastSeen.toLocaleString()}</time>}</small>}
    </div>
    <div className="remote-actions">
      <label>Approved<input type="checkbox" checked={approved} disabled={!approved && !connected}
        aria-label={`Approve ${label}`} onChange={event => void request({ action: 'device', id, approved: event.target.checked })}/></label>
      {approved && <button disabled={!live} aria-label={`Generate pairing code for ${label}`}
        onClick={generate}>Generate code</button>}
      {sessions > 0 && <button aria-label={`Revoke sessions for ${label}`}
        onClick={() => void request({ action: 'revoke', id })}>Revoke sessions</button>}
    </div>
  </div>
}

export function RemoteAdmin({ providers }: { providers: Provider[] }) {
  const { view, busy, error, request } = useRemote()
  const [portDraft, setPort] = useState<string>()
  const [providerId, selectProvider] = useState('')
  const [chosen, chooseModels] = useState<string[]>([])
  const [pairDevice, setPairDevice] = useState('')
  const port = Number(portDraft ?? view?.port)
  const validPort = Number.isInteger(port) && port >= 1024 && port <= 65535
  const shareable = providers.filter(item => item.enabled && (item.model || item.models.length))
  const provider = shareable.find(item => item.id === providerId)
  const models = provider ? [...new Set([provider.model,...provider.models.map(m=>m.id)].filter(Boolean))] : []

  async function service(action: 'enable' | 'disable' | 'restart') {
    if (!view || (action !== 'disable' && !validPort)) return
    if (await request({ action, port: action === 'disable' ? view.port : port })) setPort(undefined)
  }

  function share() {
    if (!provider || !chosen.length || busy) return
    if (!window.confirm(`Share ${chosen.length} model(s) from "${provider.name}" with paired devices? This replaces any previous selection. Flo will persist the provider configuration and any API key from this tab in host storage until you unshare it.`)) return
    const key = credentials.read(provider.id, provider.url)
    void request({ action: 'share', provider:{...provider,model:chosen[0],models:chosen.map(id=>provider.models.find(m=>m.id===id)??{id})}, key })
  }

  return <div className="remote-admin">
    <section>
      <div className="remote-heading">
        <h3>Remote access</h3>
        <button disabled={busy} onClick={() => void request()}>Refresh</button>
      </div>
      <small role="status">{busy ? (view ? 'Working…' : 'Loading…') : view?.status}</small>
      {error && <small role="alert" className="remote-error">{error}</small>}
      {view && <>
        <small>Tailscale {view.version || 'version unavailable'} · {view.connected ? 'Connected' : 'Disconnected'} · Remote access {view.enabled ? 'enabled' : 'disabled'}</small>
        <small className="remote-notice">Enabling HTTPS can publish this host’s Tailscale DNS name in public Certificate Transparency logs. Access remains on your tailnet.</small>
        <small>Only enable if you trust every HTTPS service on this hostname. Cookies span ports. Paired devices can edit workspace files. Remote commands are disabled.</small>
        <fieldset disabled={busy}>
          <h3>Allowed remote modes</h3>
          <small>Applies to the next run on every paired device. Commands remain disabled.</small>
          {agentModes.map(mode=><label key={mode}>{mode}
            <input type="checkbox" checked={view.allowedModes.includes(mode)} onChange={event=>{
              const allowedModes=agentModes.filter(m=>m===mode?event.target.checked:view.allowedModes.includes(m))
              void request({action:'modes',allowedModes})
            }}/>
          </label>)}
          <label>HTTPS port<input type="number" min={1024} max={65535} step={1} required
            value={portDraft ?? view.port} onChange={event => setPort(event.target.value)}/></label>
          <div className="remote-actions">
            {view.enabled ? <>
              <button onClick={() => void service('disable')}>Disable</button>
              <button disabled={!validPort || !view.connected} onClick={() => void service('restart')}>Restart</button>
            </> : <button disabled={!validPort || !view.connected} onClick={() => void service('enable')}>Enable</button>}
          </div>
        </fieldset>
        {view.url && <div className="remote-address">
          <QRCodeSVG value={view.url} size={112} marginSize={4} title="Remote access URL QR code"/>
          <div><code>{view.url}</code><br/><Copy text={view.url} label="Copy URL"/></div>
        </div>}
      </>}
    </section>
    {view && <>
      <section>
        <h3>Devices</h3>
        <small>Only peers visible to this host appear here. Approve a device, then generate a code for it.</small>
        {!busy && view.code && <div className="remote-heading remote-notice">
          <div role="status">Pairing code for {pairDevice}: <code>{view.code}</code>
            <small>Single use · expires after 5 minutes</small></div>
          <Copy key={view.code} text={view.code} label="Copy code"/>
        </div>}
        {view.peers.length === 0 && <small>No tailnet devices found.</small>}
        <fieldset disabled={busy}>
          {view.peers.map(peer => <Device key={peer.id} peer={peer} connected={view.connected} live={!!view.url}
            request={request} generate={async () => {
              const next = await request({ action: 'code', id: peer.id })
              if (next?.code) setPairDevice(peer.name || peer.dns || peer.id)
            }}/>)}
        </fieldset>
      </section>
      <section>
        <h3>Shared providers</h3>
        <small>Paired devices can use these providers through this host. Their API keys stay on the host.</small>
        {view.shared.length === 0 && <small>No providers shared.</small>}
        <fieldset disabled={busy}>
          {view.shared.map(item => <div className="remote-heading remote-shared" key={item.id}>
            {item.name}
            <button aria-label={`Unshare ${item.name}`} onClick={() => void request({ action: 'unshare', id: item.id })}>Unshare</button>
          </div>)}
          {shareable.length > 0 ? <>
            <label>Local provider<select value={providerId} onChange={event => {
              const next=shareable.find(p=>p.id===event.target.value)
              selectProvider(event.target.value)
              chooseModels(next?.model?[next.model]:[])
            }}>
              <option value="">Select a provider</option>
              {shareable.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            {models.map(id=><label key={id}>{id}<input type="checkbox" checked={chosen.includes(id)}
              onChange={event=>chooseModels(event.target.checked?[...chosen,id]:chosen.filter(m=>m!==id))}/></label>)}
            <button disabled={!provider || !chosen.length || !view.connected} onClick={share}>Share provider</button>
          </> : <small>Enable a local provider and configure a model to share it.</small>}
        </fieldset>
      </section>
    </>}
  </div>
}

export function RemotePair() {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !code.trim()) return
    setBusy(true)
    setError('')
    try {
      await api('pair', { code: code.trim() })
      window.location.reload()
    } catch {
      setError('Pairing failed. Check the code or generate a new one on the Flo host.')
      setBusy(false)
    }
  }

  return <main className="remote-pair">
    <div className="remote-pair-panel">
      <p aria-hidden="true" className="remote-face">+_+</p>
      <h1>Pair with Flo</h1>
      <p>On the Flo host, open Settings → Remote and generate a pairing code for this device.</p>
      <form onSubmit={pair}>
        <label>Pairing code<input required value={code} autoComplete="one-time-code"
          inputMode="numeric" pattern="[0-9]{8}" maxLength={8} spellCheck={false}
          disabled={busy} onChange={event => setCode(event.target.value)}/></label>
        <button type="submit" disabled={busy || !code.trim()}>{busy ? 'Pairing…' : 'Pair this browser'}</button>
      </form>
      {error && <p className="remote-error" role="alert">{error}</p>}
    </div>
  </main>
}

export function RemoteSettings({ children }: { children: ReactNode }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function signOut() {
    setBusy(true)
    setError('')
    try {
      await endpoint('logout', {})
      window.location.reload()
    } catch {
      setError('Couldn’t sign out. Try again.')
      setBusy(false)
    }
  }

  return <div className="sheet">
    <h2>Settings</h2>
    {children}
    <section>
      <h3>This browser</h3>
      <small>Reload to refresh shared models. Workspace tools use host permissions. Commands, external MCP and administration require the local app.</small>
      <small>Chat history is stored in this browser. Signing out keeps this history on the device.</small>
      <button disabled={busy} onClick={() => void signOut()}>{busy ? 'Signing out…' : 'Sign out'}</button>
      {error && <small className="remote-error" role="alert">{error}</small>}
    </section>
  </div>
}
