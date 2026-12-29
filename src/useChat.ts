import { useCallback, useRef, useState } from 'react'
import { emptyThread, selectedProvider, type Archive, type Message, type Settings } from './domain'
import { api, endpoint } from './api'
import type { Decision } from './agentTypes'
import { splitThinking } from './reasoning'
import { credentials, useStored } from './storage'
import {isAgentMode,type AgentMode} from './modes'

function initial(): Archive {
  const thread = emptyThread()
  return { current: thread.id, threads: [thread] }
}
function recover(data: Archive) {
  for (const thread of data.threads) {
    if(thread.compact?.state==='generating') interrupt(thread.compact)
    for (const m of thread.messages) {
      if (m.role === 'assistant' && ['pending','thinking','writing'].includes(m.status)) {
        m.status = 'stopped'
        if (m.run) interrupt(m.run)
      }
    }
  }
  return data
}
function interrupt(run: import('./agentTypes').Run) {
  run.state = 'interrupted'
  if(run.context) run.context.compacting=false
  run.error = 'Connection interrupted. External outcomes may be unknown.'
  for (const t of run.steps.flatMap(s => s.traces)) {
    if (t.status === 'running' || t.status === 'awaiting_approval') {
      t.status = 'cancelled'
      delete t.approval
      t.result = run.error
    }
  }
}

export function useChat(settings: Settings) {
  const [archive, save, failed] = useStored('history', initial, recover)
  const current = archive.threads.find(t => t.id === archive.current)!
  const agentMode=current.agentMode===undefined?'Agent':current.agentMode
  function setAgentMode(mode:AgentMode) {
    if(isAgentMode(mode)) save(prev=>({...prev,threads:prev.threads.map(t=>t.id===current.id?{...t,agentMode:mode}:t)}))
  }
  const [draft, change] = useState('')
  const [editing, edit] = useState<string>()
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const active = useRef('')
  const provider = selectedProvider(settings)

  function switchThread(id?: string) {
    if (controller.current) return
    const next = archive.threads.find(t => t.id === id) ?? emptyThread()
    const rest = archive.threads.filter(t => t.id !== next.id && t.messages.length)
    save({ current: next.id, threads: [next, ...rest] })
    change('')
    edit(undefined)
  }

  const startEdit = useCallback((message?: Message) => {
    if (controller.current) return
    edit(message?.id)
    change(message?.content ?? '')
  }, [])

  async function send(retryId?: string, continuation = false, manual = false) {
    if (!provider?.model || controller.current) return
    const cut = manual ? undefined : retryId ?? editing
    const index = cut ? current.messages.findIndex(m => m.id === cut) : current.messages.length
    if (index < 0 || (!manual && !retryId && !continuation && !draft.trim())) return
    // Only the latest inspector is accessible. Avoid duplicating the full
    // conversation in every historical request snapshot in browser storage.
    const history = current.messages.slice(0, index).map(m =>
      m.role === 'assistant' && m.run ? { ...m, run: { ...m.run, inspector: undefined,context:undefined } } : m)
    if (!retryId && !manual) {
      history.push({ id: crypto.randomUUID(), role: 'user', content: continuation ? 'Continue from the previous results.' : draft.trim() })
      if (!continuation) change('')
    }
    if(!manual) edit(undefined)
    const request = new AbortController()
    controller.current = request
    setBusy(true)
    const response: Extract<Message, { role: 'assistant' }> = {
      id: crypto.randomUUID(), role: 'assistant', content: '', raw: '', reasoning: '',
      model: provider.model, providerName: provider.name, providerId: provider.id, status: 'pending',
    }
    active.current = response.id
    let separate = '', frame = 0
    function publish() {
      frame = 0
      const parts = splitThinking(response.raw, separate)
      response.content = parts.content
      response.reasoning = parts.reasoning
      if (['pending','thinking','writing'].includes(response.status) && (response.raw || separate)) {
        response.status = parts.thinking || (parts.reasoning && !parts.content.trim()) ? 'thinking' : 'writing'
      }
      const next=manual ? { compact:response.run } : { messages:[...history, { ...response }],compact:undefined }
      save(prev => ({ ...prev, threads: prev.threads.map(t => t.id === current.id ? { ...t, ...next } : t) }))
    }
    publish()
    try {
      const context=provider.contexts?.[provider.model]
      const stream = await endpoint('run', {
        agentMode,context,manual,summaryModel:provider.models.find(m=>m.id===context?.summaryModel),
        id: response.id, provider: provider.name, providerId: provider.id, thread: current.id,
        mode: provider.toolModes?.[provider.model] ?? 'auto',
        url: provider.url, key: credentials.read(provider.id, provider.url),
        model: provider.models.find(m => m.id === provider.model) ?? { id: provider.model },
        generation: settings.generation, prompt: settings.prompt.enabled ? settings.prompt.text : '',
        history: history.map(m => ({ role: m.role, content: m.content,
          ...(m.role === 'assistant' ? {runId:m.run?.id, localData:m.run?.localData} : {}) })),
      }, request.signal)
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const lines = (buffer + value).split('\n')
        buffer = lines.pop()!
        for (const line of lines) {
          const event = JSON.parse(line)
          response.raw = event.raw
          separate = event.separate
          response.run = event.run
          response.model = event.run.model
          response.status = 'pending'
          if (!frame) frame = requestAnimationFrame(publish)
        }
      }
      const run = response.run
      if (!run || ['generating','awaiting_approval','executing_tools'].includes(run.state)) throw new Error('Run interrupted.')
      response.status = run.state === 'completed' ? 'complete' : run.state === 'cancelled' ? 'stopped' : 'error'
      response.error = run.error === 'Run stopped.' ? undefined : run.error
    } catch (error) {
      if (response.run) interrupt(response.run)
      response.status = 'error'
      response.error = response.run?.error ?? (error instanceof Error ? error.message : 'Connection interrupted.')
      if(manual && !response.run) response.run={id:response.id,model:provider.model,provider:provider.name,
        state:'failed',error:response.error,steps:[],executed:0,iterations:0}
    } finally {
      if (request.signal.aborted) {
        response.status = 'stopped'
        response.error = 'Stop requested. External actions may have completed.'
      }
      cancelAnimationFrame(frame)
      publish()
      controller.current = null
      active.current = ''
      setBusy(false)
    }
  }
  return { archive, current, agentMode,setAgentMode,switchThread, draft, change, editing, startEdit, busy, failed,
    provider, send, compact:()=>void send(undefined,false,true), resume: () => void send(undefined, true),
    decide: async (approval: string, decision: Decision) => { await api('decision', { id: active.current, approval, decision }) },
    stop: () => {
      const request = controller.current
      void api('stop', { id: active.current }).catch(() => request?.abort())
    } }
}
export type Chat = ReturnType<typeof useChat>
