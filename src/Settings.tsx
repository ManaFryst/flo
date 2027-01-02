import { useEffect, useRef, useState } from 'react'
import { defaultPrompt, selectedProvider, type Settings, type Parameter, type Provider } from './domain'
import { describe, normalizeUrl } from './provider'
import { endpoint } from './api'
import { credentials } from './storage'
import { WebSearchSettings } from './Builtins'
import { RemoteAdmin, RemoteSettings, remoteMode } from './Remote'
import { ContextPreferences } from './Context'
import { Skills } from './Skills'

export type Preferences = { settings: Settings; update: (next: Settings) => void }

export function PromptEditor({ settings, update }: Preferences) {
  const [draft, set] = useState(settings.prompt)
  const dirty = draft.text !== settings.prompt.text || draft.enabled !== settings.prompt.enabled
  return <div className="sheet prompt">
    <h2>System Prompt</h2>
    <div className="tools">
      <label><input type="checkbox" checked={draft.enabled}
        onChange={e => set({ ...draft, enabled: e.target.checked })}/> Enabled</label>
      <small>{Array.from(draft.text).length} characters</small>
      <small role="status">{dirty ? 'Unsaved changes' : 'Saved'}</small>
    </div>
    <textarea aria-label="System prompt" spellCheck={false} value={draft.text}
      onChange={e => set({ ...draft, text: e.target.value })}/>
    <div className="tools">
      <button disabled={!dirty} onClick={() => update({ ...settings, prompt: draft })}>Save changes</button>
      <button onClick={() => set(defaultPrompt)}>Reset to default</button>
      <button onClick={() => set({ ...draft, text: '' })}>Clear</button>
    </div>
  </div>
}

const parameters: [Parameter, string, number, number?][] = [
  ['temperature', 'Temperature', 0, 2],
  ['top_p', 'Top P', 0, 1],
  ['max_tokens', 'Maximum output tokens', 1],
  ['frequency_penalty', 'Frequency penalty', -2, 2],
  ['presence_penalty', 'Presence penalty', -2, 2],
]

function Generation({ settings, update }: Preferences) {
  const generation = settings.generation
  return <section className="generation">
    <h3>Generation</h3>
    <small>Leave blank to use provider defaults. Set only options your model accepts.</small>
    {parameters.map(([key, label, min, max]) =>
      <label key={key}>{label}
        <input type="number" min={min} max={max} step={key === 'max_tokens' ? 1 : 'any'}
          placeholder="Default" defaultValue={generation[key]} onInput={e => {
            const field = e.currentTarget
            const value = field.validity.valid && field.value ? field.valueAsNumber : undefined
            update({ ...settings, generation: { ...generation, [key]: value } })
          }} onBlur={e => { if (!e.currentTarget.validity.valid) e.currentTarget.reportValidity() }}/>
      </label>)}
    <label>Streaming<input type="checkbox" checked={generation.stream}
      onChange={e => update({ ...settings, generation: { ...generation, stream: e.target.checked } })}/></label>
  </section>
}

export function ModelInput({ provider, select }: { provider: Provider; select: (id: string) => void }) {
  return <label>Model ID
    <input list="models" placeholder="Enter or select a model" value={provider.model}
      onChange={e => select(e.target.value)} spellCheck={false}/>
    <datalist id="models">{provider.models.map(m => <option key={m.id} value={m.id}/>)}</datalist>
  </label>
}

type EditorProps = Preferences & { initial: Provider; close: () => void }
function ProviderEditor({ initial, close, settings, update }: EditorProps) {
  const [item, set] = useState(initial)
  const [key, setKey] = useState(() => credentials.read(initial.id, initial.url))
  const [status, report] = useState('')
  const [working, wait] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const exists = settings.providers.some(p => p.id === item.id)

  async function check(refresh: boolean) {
    const controller = new AbortController()
    request.current = controller
    const timeout = setTimeout(() => controller.abort(), 12000)
    wait(true)
    report('Connecting…')
    try {
      const models: Provider['models'] = await (await endpoint('discover', { url: item.url, key: key.trim() }, controller.signal)).json()
      if (refresh) set({ ...item, models, model: item.model || models[0]?.id || '' })
      report(`Connected · ${models.length} models${refresh ? ' refreshed' : ' available'}`)
    } catch (error) { report(error instanceof Error ? error.message : describe(error)) }
    finally { wait(false); clearTimeout(timeout) }
  }
  async function save() {
    try {
      const saved = { ...item, url: normalizeUrl(item.url), name: item.name.trim(), model: item.model.trim() }
      if (!saved.name) return report('Enter a provider name.')
      if(saved.mediaModes || initial.mediaModes) {
        wait(true)
        await endpoint('media-models',{url:saved.url,providerId:saved.id,modes:saved.mediaModes??{}})
      }
      credentials.save(saved.id, saved.url, key.trim())
      const providers = exists ? settings.providers.map(p => p.id === saved.id ? saved : p) : [...settings.providers, saved]
      const next = { ...settings, providers }
      update({ ...next, selected: selectedProvider(next)?.id ?? '' })
      close()
    } catch (error) { report(error instanceof Error?error.message:describe(error)) }
    finally {wait(false)}
  }
  function remove() {
    if (!confirm(`Remove ${item.name} and its saved key?`)) return
    credentials.save(item.id, '', '')
    const next = { ...settings, providers: settings.providers.filter(p => p.id !== item.id) }
    update({ ...next, selected: selectedProvider(next)?.id ?? '' })
    close()
  }
  return <>
    <h2>{exists ? 'Edit provider' : 'Add provider'}</h2>
    <fieldset disabled={working}>
      <label>Display name<input autoFocus value={item.name} placeholder="Local server"
        onChange={e => set({ ...item, name: e.target.value })}/></label>
      <label>Base URL<input type="url" placeholder="http://127.0.0.1:8080/v1" value={item.url}
        onChange={e => {
          setKey('')
          set({ ...item, url: e.target.value, models: [],contexts:undefined,mediaModes:undefined })
          report('')
        }}/></label>
      <label>API key<input type="password" autoComplete="off" value={key} placeholder="Optional · this tab only"
        onChange={e => setKey(e.target.value)}/></label>
      <ModelInput provider={item} select={model => set({ ...item, model })}/>
      <label>Native tools<select disabled={!item.model} value={item.toolModes?.[item.model] ?? 'auto'}
        onChange={e => set({ ...item, toolModes: { ...item.toolModes, [item.model]: e.target.value as 'auto'|'enabled'|'disabled' } })}>
        <option value="auto">Auto</option><option value="enabled">Enabled</option><option value="disabled">Disabled</option>
      </select></label>
      <small>Auto uses advertised parameters when available. Otherwise it tries native tools when connected.</small>
      {(['image','video'] as const).map(kind=><label key={kind}>{kind==='image'?'Image input':'Video input'}
        <select disabled={!item.model} value={item.mediaModes?.[item.model]?.[kind]??'auto'}
          onChange={e=>set({...item,mediaModes:{...item.mediaModes,[item.model]:{
            ...item.mediaModes?.[item.model],[kind]:e.target.value}}})}>
          <option value="auto">Auto · {item.models.find(m=>m.id===item.model)?.[kind]?'on':'off'}</option>
          <option value="enabled">Enabled</option><option value="disabled">Disabled</option>
        </select>
      </label>)}
      <small>Refresh models to detect input support. Auto keeps unadvertised media off. Attachments go to the selected provider.</small>
      <label>Enabled<input type="checkbox" checked={item.enabled} onChange={e => set({ ...item, enabled: e.target.checked })}/></label>
      <div className="tools">
        <button onClick={() => check(false)}>Test connection</button>
        <button onClick={() => check(true)}>Refresh models</button>
      </div>
    </fieldset>
    <small role="status">{status || 'Discovery is optional. You can enter a model ID directly.'}</small>
    <div className="tools">
      <button disabled={working} onClick={save}>Save provider</button>
      <button onClick={close}>Cancel</button>
      {exists && <button disabled={working} onClick={remove}>Remove</button>}
    </div>
  </>
}

export function SettingsView({ settings, update }: Preferences) {
  const [editor, edit] = useState<Provider>()
  const [tab, selectTab] = useState<'general' | 'remote' | 'context' | 'skills'>('general')
  const active = selectedProvider(settings)
  const sheet = useRef<HTMLDivElement>(null)
  useEffect(() => { if (sheet.current) sheet.current.scrollTop = 0 }, [editor, tab])
  if (remoteMode() === 'paired') {
    return <RemoteSettings><Generation {...{ settings, update }}/></RemoteSettings>
  }
  return <div className="sheet" ref={sheet}>
    {editor ? <ProviderEditor {...{ settings, update }} initial={editor} close={() => edit(undefined)}/> : <>
      <h2>Settings</h2>
      <div className="remote-tabs" role="group" aria-label="Settings sections">
        <button aria-pressed={tab === 'general'} onClick={() => selectTab('general')}>General</button>
        <button aria-pressed={tab === 'context'} onClick={() => selectTab('context')}>Context</button>
        <button aria-pressed={tab === 'skills'} onClick={() => selectTab('skills')}>Skills</button>
        <button aria-pressed={tab === 'remote'} onClick={() => selectTab('remote')}>Remote</button>
      </div>
      {tab === 'context' ? <ContextPreferences key={active?.model} provider={active} settings={settings} update={update}/> :
      tab === 'skills' ? <Skills/> :
      tab === 'remote' ? <RemoteAdmin providers={settings.providers}/> : <>
        <section>
          <h3>Providers</h3>
          {settings.providers.map(p => <div className="provider" key={p.id}>
            <div>{p.name}<small>{p.model || 'No model selected'}</small></div>
            {!p.enabled ? <small>Disabled</small> : active?.id === p.id ? <small>Default</small>
              : <button onClick={() => update({ ...settings, selected: p.id })}>Set default</button>}
            <button onClick={() => edit(p)}>Edit</button>
          </div>)}
          <button onClick={() => edit({ id: crypto.randomUUID(), name: '', url: '', enabled: true, models: [], model: '' })}>
            + Add provider
          </button>
        </section>
        <WebSearchSettings/>
        <Generation {...{ settings, update }}/>
      </>}
    </>}
  </div>
}
