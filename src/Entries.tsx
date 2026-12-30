import { lazy, memo, Suspense, useCallback, useMemo } from 'react'
import type { Source } from './agentTypes'
import { safeSources } from './citations'
import { Copy } from './Copy'
import type { Live } from './ChatControls'
import type { Message } from './domain'
import { ToolTrace } from './Execution'
import { Attachments } from './Attachments'

const Content = lazy(() => import('./Markdown').then(module => ({ default: module.RichText })))

export function Entries({ chat, focus }: Live) {
  const { startEdit } = chat
  const edit = useCallback((m: Message) => { startEdit(m); focus() }, [startEdit, focus])
  return chat.current.messages.map((m, i) => {
    const last = i === chat.current.messages.length - 1
    return <Entry key={m.id} m={m} edit={edit} busy={chat.busy}
      streaming={last && chat.busy} retry={last && !chat.busy ? chat.send : undefined}
      decide={last && chat.busy && m.role === 'assistant' && m.run?.state === 'awaiting_approval' ? chat.decide : undefined}
      resume={last && !chat.busy && m.role === 'assistant' && m.run?.state === 'limit_reached' ? chat.resume : undefined}
      disabled={!chat.provider?.model || !!chat.editing || chat.uploading}/>
  })
}

type EntryProps = {
  m: Message
  busy: boolean
  streaming: boolean
  disabled: boolean
  retry?: (id: string) => void
  decide?: Live['chat']['decide']
  resume?: Live['chat']['resume']
  edit: (m: Message) => void
}

function SourceDate({ label, date }: { label: string; date?: string }) {
  if (!date) return null
  const parsed = new Date(date)
  if (!Number.isFinite(parsed.getTime())) return <> · {label} {date}</>
  const iso = parsed.toISOString()
  return <> · {label} <time dateTime={iso} title={date}>{iso.slice(0, 10)}</time></>
}

function Sources({ sources }: { sources: ReadonlyMap<number, Source> }) {
  if (!sources.size) return null
  return <details className="run-sources">
    <summary>Sources ({sources.size})</summary>
    <ul>
      {[...sources.values()].sort((a, b) => a.id - b.id).map(source => <li key={source.id}>
        <a href={source.url} target="_blank" rel="noopener noreferrer">
          [{source.id}] {source.title?.trim() || source.url}
        </a>
        <small>{source.provider}
          <SourceDate label="Published" date={source.published}/>
          <SourceDate label="Retrieved" date={source.retrieved}/>
        </small>
      </li>)}
    </ul>
  </details>
}

const Entry = memo(function Entry({ m, busy, streaming, disabled, retry, decide, resume, edit }: EntryProps) {
    const runSources = m.role === 'assistant' ? m.run?.sources : undefined
    const sources = useMemo(() => safeSources(runSources), [runSources])
    if (m.role === 'user') return <div className="entry user">
      {m.content && <div>{m.content}</div>}
      {m.media?.length ? <Attachments items={m.media}/> : null}
      <div className="actions">
        <button disabled={busy} onClick={() => edit(m)}>Edit</button>
      </div>
    </div>
    const steps = m.run?.steps
    const generating = streaming && (!m.run || m.run.state === 'generating')
    const retryNote = retry && !!m.run?.executed
    return <div className="entry assistant">
      {steps?.map((step, index) => <div className="execution-step" key={index}>
        {step.reasoning && <details className="thinking">
          <summary>Thinking</summary>
          <div>{step.reasoning}</div>
        </details>}
        {step.content && <Suspense fallback={<small>Rendering…</small>}>
          <Content text={step.content} streaming={false} sources={sources}/>
        </Suspense>}
        {step.traces.map(trace => <ToolTrace key={trace.id} trace={trace}
          decide={index === steps.length - 1 ? decide : undefined}/>)}
      </div>)}
      {m.status === 'pending' && generating && <small>Waiting…</small>}
      {(m.reasoning || m.status === 'thinking') && <details className="thinking">
        <summary>{m.status === 'thinking' ? 'Thinking…' : 'Thinking'}</summary>
        <div>{m.reasoning}</div>
      </details>}
      {m.content && <Suspense fallback={<small>Rendering…</small>}>
        <Content text={m.content} streaming={generating} sources={sources}/>
      </Suspense>}
      <Sources sources={sources}/>
      {m.error && <small role="alert">{m.error}</small>}
      {m.status === 'stopped' && !m.error && <small>Stopped</small>}
      {retryNote && <small className="run-retry-note" id={`retry-${m.id}`}>Running this again may repeat tool actions.</small>}
      <div className="actions">
        {m.content && <Copy text={m.content}/>}
        {resume ? <button disabled={disabled} onClick={resume}>Continue</button> :
        retry && <button disabled={disabled} aria-describedby={retryNote ? `retry-${m.id}` : undefined} onClick={() => retry(m.id)}>
          {m.error || m.status === 'stopped' ? 'Retry' : 'Regenerate'}
        </button>}
      </div>
    </div>
})
