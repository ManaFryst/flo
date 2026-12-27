import { useState } from 'react'
import type { Chat } from './useChat'
import { ModelInput, type Preferences } from './Settings'
import { selectedProvider, type Message } from './domain'
import { RunInspector } from './Execution'

export type Live = Preferences & { chat: Chat; configure: () => void; focus: () => void; refreshModels?: () => Promise<void> }

function latestRun(messages: Message[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'assistant' && message.run) return message.run
  }
}

export function ChatControls({ chat, settings, update, configure, focus, refreshModels }: Live) {
  const [panel, set] = useState<'models' | 'history'>()
  const provider = selectedProvider(settings)
  const { current, archive, busy } = chat
  const [model, choose] = useState('')
  const [inspecting, inspect] = useState(false)
  const run = latestRun(current.messages)
  const [refresh, setRefresh] = useState<'loading'|'failed'>()
  const modelLabel = provider ? `${provider.name} / ${provider.model || 'Choose model'}` :
    !refreshModels ? 'Configure provider' : refresh === 'loading' ? 'Refreshing…' :
      refresh === 'failed' ? 'Retry refresh' : 'Refresh models'
  function select(id: string, model: string) {
    update({ ...settings, selected: id, providers: settings.providers.map(p => p.id === id ? { ...p, model } : p) })
    set(undefined)
    focus()
  }
  return <div className="chat-controls">
    <div className="tools">
      <button className="chat-model" title={modelLabel} disabled={busy || refresh === 'loading'} aria-expanded={panel === 'models'} onClick={() => {
        if (!provider && refreshModels) {
          setRefresh('loading')
          void refreshModels().then(() => setRefresh(undefined), () => setRefresh('failed'))
          return
        }
        if (!provider) return configure()
        choose(provider.model)
        set(panel === 'models' ? undefined : 'models')
      }}>{modelLabel}</button>
      {archive.threads.length > 1 && <button disabled={busy} onClick={() => set(panel === 'history' ? undefined : 'history')}>History</button>}
      <button disabled={busy || !current.messages.length} onClick={() => {
        chat.switchThread(); set(undefined); focus()
      }}>New chat</button>
      {run && <button aria-haspopup="dialog" onClick={() => { set(undefined); inspect(true) }}>Inspect</button>}
    </div>
    {run && inspecting && <RunInspector run={run} close={() => inspect(false)}/>}
    {panel && !busy && <div className="picker">
      {panel === 'models' && provider ? <>
        {settings.providers.filter(p => p.enabled).map(p => <div key={p.id}>
          <button onClick={() => {
            update({ ...settings, selected: p.id })
            choose(p.model)
          }} aria-pressed={p.id === provider.id}>{p.name}</button>
          {p.id === provider.id && <>
            {p.url && <div className="tools">
              <ModelInput provider={{ ...p, model }} select={choose}/>
              <button disabled={!model.trim()} onClick={() => select(p.id, model.trim())}>Use model</button>
            </div>}
            <div className="ids">
              {p.models.map(m => <button key={m.id} onClick={() => select(p.id, m.id)}>{m.id}</button>)}
            </div>
          </>}
        </div>)}
        <button onClick={configure}>Settings</button>
      </> : archive.threads.map(t => <button key={t.id} aria-pressed={t.id === current.id}
        onClick={() => { chat.switchThread(t.id); set(undefined); focus() }}>
        {t.messages[0]?.content || 'New chat'}
      </button>)}
    </div>}
  </div>
}
