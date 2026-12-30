import { useCallback, useRef, useState } from 'react'
import { effectiveModel, emptyThread, selectedProvider, type Archive, type MediaRef, type Message, type Model, type Settings } from './domain'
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

function acceptsMedia(model: Model | undefined, type: string) {
  if (type.startsWith('image/')) return model?.image === true
  if (type.startsWith('video/')) return model?.video === true
  return false
}

function hasIncompatibleMedia(items: MediaRef[] | undefined, model: Model | undefined) {
  return items?.some(item => !acceptsMedia(model, item.type)) === true
}

async function uploadMedia(file: File, signal: AbortSignal): Promise<MediaRef> {
  const response = await fetch('/api/media', {
    method: 'POST', headers: { 'X-Flo': '1', 'Content-Type': file.type },
    body: file, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  })
  if (response.status === 401 && document.querySelector('meta[name="flo-remote"][content="paired"]')) {
    location.reload()
    throw new Error('Session expired. Pair this browser again.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(data?.error || `Upload failed (${response.status}).`)
  if (!data || typeof data.hash !== 'string' || typeof data.type !== 'string' || typeof data.size !== 'number') {
    throw new Error('The service did not return an attachment reference.')
  }
  const { hash, type, size, duration } = data
  return { hash, type, size, ...(typeof duration === 'number' ? { duration } : {}) }
}

export function useChat(settings: Settings) {
  const [archive, save, failed] = useStored('history', initial, recover)
  const current = archive.threads.find(t => t.id === archive.current)!
  const agentMode=current.agentMode===undefined?'Agent':current.agentMode
  function setAgentMode(mode:AgentMode) {
    if(isAgentMode(mode)) save(prev=>({...prev,threads:prev.threads.map(t=>t.id===current.id?{...t,agentMode:mode}:t)}))
  }
  const [draft, change] = useState('')
  const [media, setMedia] = useState<MediaRef[]>([])
  const [mediaError, setMediaError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [editing, edit] = useState<string>()
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const upload = useRef<AbortController | null>(null)
  const active = useRef('')
  const provider = selectedProvider(settings)
  const model = provider ? effectiveModel(provider) : undefined
  const mediaAccept = [model?.image && 'image/jpeg,image/png,image/webp',
    model?.video && 'video/mp4,video/webm'].filter(Boolean).join(',')
  const attachReason = busy ? 'Wait for the current reply to finish.' : uploading ? 'An attachment upload is in progress.'
    : !provider?.model ? 'Choose a model to attach images or videos.'
    : !mediaAccept ? 'This model doesn’t support image or video attachments.' : ''
  const draftHistory = editing ? current.messages.slice(0, current.messages.findIndex(m => m.id === editing)) : current.messages
  const draftMediaError = provider?.model && hasIncompatibleMedia(media, model)
    ? 'This model doesn’t support all draft attachments. Switch models or remove those attachments.'
    : media.filter(item => item.type.startsWith('image/')).length > 4 ||
      media.filter(item => item.type.startsWith('video/')).length > 1
      ? 'Limit: four images and one video per message. Remove extra attachments to send.' : ''
  const historyMediaNotice = provider?.model && draftHistory.some(m => hasIncompatibleMedia(m.media, model))
    ? 'This model will skip unsupported attachments from earlier messages.' : ''

  const resetMedia = useCallback((items: MediaRef[] = []) => {
    upload.current?.abort()
    upload.current = null
    setUploading(false)
    setMedia(items)
    setMediaError('')
  }, [])

  async function attach(files: File[]) {
    if (!files.length) return
    if (attachReason || controller.current || upload.current) {
      setMediaError(attachReason || 'Wait for the current upload or reply to finish.')
      return
    }
    const request = new AbortController()
    upload.current = request
    setUploading(true)
    setMediaError('')
    const errors = new Set<string>()
    try {
      for (const file of files) {
        if (request.signal.aborted) return
        try {
          // The browser may infer MIME from a misleading filename.
          const item = await uploadMedia(file, request.signal)
          if (request.signal.aborted) return
          if (acceptsMedia(model,item.type)) {
            setMedia(items => items.some(existing => existing.hash === item.hash) ? items : [...items, item])
            continue
          }
          errors.add('This model accepts ' + (model?.image && model.video ? 'images and videos'
            : model?.image ? 'images only' : 'videos only') + '.')
        } catch (error) {
          if (request.signal.aborted) return
          errors.add(error instanceof Error ? error.message : 'Attachment upload failed.')
        }
      }
      setMediaError([...errors].join(' '))
    } finally {
      if (upload.current === request) {
        upload.current = null
        setUploading(false)
      }
    }
  }

  function switchThread(id?: string) {
    if (controller.current) return
    const next = archive.threads.find(t => t.id === id) ?? emptyThread()
    const rest = archive.threads.filter(t => t.id !== next.id && t.messages.length)
    save({ current: next.id, threads: [next, ...rest] })
    change('')
    edit(undefined)
    resetMedia()
  }

  const startEdit = useCallback((message?: Message) => {
    if (controller.current) return
    edit(message?.id)
    change(message?.content ?? '')
    resetMedia(message?.media)
  }, [resetMedia])

  async function send(retryId?: string, continuation = false, manual = false) {
    if (!provider?.model || controller.current || upload.current) return
    const cut = manual ? undefined : retryId ?? editing
    const index = cut ? current.messages.findIndex(m => m.id === cut) : current.messages.length
    if (index < 0 || (!manual && !retryId && !continuation && !draft.trim() && !media.length)) return
    if (retryId && hasIncompatibleMedia(current.messages[index - 1]?.media, model)) {
      setMediaError('This model doesn’t support the attachments in the message you’re retrying. Switch models or edit that message.')
      return
    }
    if (!retryId && !manual && !continuation && draftMediaError) return
    // Only the latest inspector is accessible. Avoid duplicating the full
    // conversation in every historical request snapshot in browser storage.
    const history = current.messages.slice(0, index).map(m =>
      m.role === 'assistant' && m.run ? { ...m, run: { ...m.run, inspector: undefined,context:undefined } } : m)
    if (!retryId && !manual) {
      history.push({ id: crypto.randomUUID(), role: 'user', content: continuation ? 'Continue from the previous results.' : draft.trim(),
        ...(!continuation && media.length ? { media } : {}) })
    }
    setMediaError('')
    if (!retryId && !manual && !continuation) {
      change('')
      resetMedia()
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
        model: model ?? { id: provider.model },
        generation: settings.generation, prompt: settings.prompt.enabled ? settings.prompt.text : '',
        history: history.map(m => ({ role: m.role, content: m.content, ...(m.media?.length ? { media: m.media } : {}),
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
    media, mediaAccept, draftMediaError, historyMediaNotice, mediaError, attachReason, attach, uploading,
    explainAttachment: () => setMediaError(attachReason),
    removeMedia: (index: number) => {
      setMedia(items => items.filter((_, i) => i !== index))
      setMediaError('')
    },
    provider, send, compact:()=>void send(undefined,false,true), resume: () => void send(undefined, true),
    decide: async (approval: string, decision: Decision) => { await api('decision', { id: active.current, approval, decision }) },
    stop: () => {
      const request = controller.current
      void api('stop', { id: active.current }).catch(() => request?.abort())
    } }
}
export type Chat = ReturnType<typeof useChat>
