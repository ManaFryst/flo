import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { greeting, hello, installation, type Turn } from './chat'
import { barProgress, clamp, mask, sample } from './motion'
import { Entries } from './Entries'
import { Attachments } from './Attachments'
import {agentModes,isAgentMode} from './modes'
import type { Live } from './ChatControls'

function Content({ text }: { text: string }) {
  if (!installation.startsWith(text)) return text
  const slack = installation.indexOf('slack')
  const telegram = installation.indexOf('telegram')
  return <>
    {text.slice(0, slack)}
    {text.length > slack && <a href="https://slack.com/" target="_blank" rel="noreferrer">
      {text.slice(slack, slack + 'slack ↗'.length)}
    </a>}
    {text.slice(slack + 'slack ↗'.length, telegram)}
    {text.length > telegram && <a href="https://telegram.org/" target="_blank" rel="noreferrer">
      {text.slice(telegram)}
    </a>}
  </>
}

type LineProps = {
  text: string
  count: number
  remaining: number
  progress?: number
  user?: boolean
  gap?: boolean
}

function Line({ text, count, remaining, progress = 1, user, gap }: LineProps) {
  const length = Math.min(text.length, Math.max(0, Math.round(count)))
  const shown = Math.round(length * remaining)
  return <div className="row" style={{ gridTemplateRows: `${progress}fr` }}>
    <div className={`${user ? 'user' : ''} ${gap ? 'gap' : ''}`}
      style={{ opacity: user ? clamp((progress - .55) * 2.5) : 1 }}>
      {user ? text.slice(0, shown) : <Content text={text.slice(0, shown)}/>}
      <i>{text.slice(shown, length)}</i>
    </div>
  </div>
}

type Props = {
  p: number
  age: number
  turns: Turn[]
  draft: string
  change: (value: string) => void
  send: () => void
  input: RefObject<HTMLTextAreaElement | null>
  reduced: boolean
  disabled: boolean
  live?: Live
}

export function Conversation({ p, age, turns, draft, change, send, input, reduced, disabled, live }: Props) {
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const picker = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)
  const chat = live?.chat
  const bar = barProgress(p, disabled)
  const remaining = clamp((p - 3) / 8)
  const time = reduced || turns.length || chat?.current.messages.length ? 100 : age
  const lastAge = age - (turns.at(-1)?.sent ?? 0)
  const busy = chat?.busy ?? (!reduced && turns.length > 0 && lastAge < 34)
  const missingModel = !!live && !chat?.provider?.model
  const latest=chat?.current.messages.at(-1)
  const info=chat?.current.compact??(latest?.role==='assistant'?latest.run:undefined)
  const cp=info?.context?.checkpoint
  const [notice,showNotice]=useState('')
  const [dragging, setDragging] = useState(false)
  const hasDraft = !!draft.trim() || !!chat?.media.length
  const canSend = hasDraft && !busy && !missingModel && !chat?.uploading && !chat?.draftMediaError
  useEffect(()=>{
    if(!cp || !info?.context?.compacted || Date.now()-Date.parse(cp.time)>6000) return
    showNotice(cp.id)
    const timer=window.setTimeout(()=>showNotice(''),6000)
    return ()=>window.clearTimeout(timer)
  },[cp?.id,info?.context?.compacted])
  function submit() {
    if (disabled || !canSend) return
    send()
  }

  useLayoutEffect(() => {
    const field = input.current!
    field.style.height = 'auto'
    field.style.height = `${field.scrollHeight}px`
  }, [draft, input])

  useLayoutEffect(() => {
    const el = log.current!
    follow.current = true
    el.scrollTop = el.scrollHeight
    const observer = new ResizeObserver(() => {
      if (follow.current && el.scrollHeight > el.clientHeight && el.firstElementChild!.clientHeight >= el.clientHeight) {
        el.scrollTop = el.scrollHeight
      }
    })
    observer.observe(el)
    observer.observe(el.firstElementChild!)
    return () => observer.disconnect()
  }, [chat?.current.id])

  useLayoutEffect(() => {
    const el = log.current!
    // Use the layout height, excluding text still rising behind the composer.
    if (follow.current && p === 12 && (lastAge < 36 || age < 43)) {
      const padding = parseFloat(getComputedStyle(el).paddingBottom)
      el.scrollTop = el.firstElementChild!.clientHeight + padding - el.clientHeight
    }
  }, [age, lastAge, p])

  return <section className="conversation" inert={disabled}
    style={{ transform: `translateY(${(1 - bar) * 4}em)` }}>
    <div className="log" ref={log} role="log" aria-label="Conversation" aria-busy={busy}
      onScroll={e => {
        const el = e.currentTarget
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48
      }}>
      <div className="messages">
        <Line text={hello} count={sample(time - 16,[0,1,3,5,6])} remaining={remaining}/>
        <Line text={greeting} count={sample(time - 29,[0,1,3,6,11,14,18,21,30,33,36,38,40])}
          remaining={remaining} progress={clamp((time - 29) / 4)}/>
        {live && <div style={p < 12 ? { clipPath: `inset(0 ${(1 - remaining) * 100}% 0 0)` } : undefined}>
          <Entries {...live}/>
        </div>}
        {turns.map(({ text, answer, sent }, index) => {
          const t = reduced ? 40 : age - sent
          return <div key={index}>
            <Line user gap text={text} count={text.length} remaining={remaining}
              progress={sample(t,[0,.035,.11,.23,.36,.66,.79,.9,.97,1])}/>
            {t >= 17 && <Line gap text={answer} remaining={remaining}
              progress={sample(t - 17,[0,.07,.18,.45,.58,.7,.82,.91,1])}
              count={sample(t - 21,[0,1,3,5,12,15,20,24,28,36,40,42,44]) / 44 * answer.length}/>}
          </div>
        })}
      </div>
    </div>
    {info?.context?.compacting ? <div className="editing" role="status">Compacting context…</div> :
      chat?.current.compact?.error ? <div className="editing" role="alert">{chat.current.compact.error}</div> :
      cp && cp.id===notice && !draft && <div className="editing" role="status">Context compacted · ~{cp.before.tokens} → ~{cp.after.tokens}</div>}
    {chat?.editing && <div className="editing">Editing replaces later messages. <button onClick={() => chat.startEdit()}>Cancel</button></div>}
    {missingModel && hasDraft && <div className="editing" role="status">
      {live?.refreshModels ? 'Share a model on the host in Settings → Remote, then tap Refresh models.'
        : chat?.provider ? 'Choose a model above to send.' : 'Configure a provider above to send.'}
    </div>}
    {chat && <Attachments items={chat.media} remove={chat.removeMedia}/>}
    {chat?.uploading && <div className="editing" role="status">Uploading attachments…</div>}
    {dragging && chat?.attachReason && !chat.uploading &&
      <div className="editing attachment-notice" role="status">{chat.attachReason}</div>}
    {chat?.historyMediaNotice && <div className="editing attachment-notice" role="status">{chat.historyMediaNotice}</div>}
    {chat?.draftMediaError && <div className="editing attachment-notice" role="status">{chat.draftMediaError}</div>}
    {chat?.mediaError && <div className="editing attachment-notice" role="alert">{chat.mediaError}</div>}
    <form className={dragging ? 'attachment-drop' : undefined}
      onSubmit={event => { event.preventDefault(); submit() }}
      onDragEnter={event => {
        if (!chat || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current++
        setDragging(true)
      }}
      onDragOver={event => {
        if (!chat || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = chat.attachReason ? 'none' : 'copy'
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (!dragDepth.current) setDragging(false)
      }}
      onDrop={event => {
        if (!chat || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        void chat.attach(Array.from(event.dataTransfer.files))
      }}>
      {chat && <>
        <input type="file" ref={picker} hidden multiple accept={chat.mediaAccept}
          onChange={event => {
            void chat.attach(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }}/>
        <button type="button" className="attach-button" aria-label="Attach media"
          aria-disabled={!!chat.attachReason} title={chat.attachReason || 'Attach media'}
          onClick={() => chat.attachReason ? chat.explainAttachment() : picker.current?.click()}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M9 13.5l6.4-6.4a2.1 2.1 0 0 1 3 3l-8 8a3.6 3.6 0 0 1-5.1-5.1l8.2-8.2"/>
          </svg>
        </button>
      </>}
      <textarea rows={1} ref={input} value={draft} placeholder="Message" aria-label="Message" enterKeyHint="enter"
        style={p < 10 ? { clipPath: `inset(0 calc(100% - ${sample(p,[0,0,0,1,2,3,4,5,6,7,8]) * .6}em) 0 0)` } : undefined}
        onChange={e => change(e.target.value)}
        onPaste={event => {
          if (!chat || !event.clipboardData.files.length) return
          if (!event.clipboardData.getData('text/plain')) event.preventDefault()
          void chat.attach(Array.from(event.clipboardData.files))
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing &&
              !window.matchMedia('(pointer: coarse)').matches) {
            event.preventDefault()
            submit()
          }
        }}/>
      {chat && <select className="agent-mode" aria-label="Conversation mode" title={busy?'Mode for the next run':'Conversation mode'}
        value={chat.agentMode} onChange={event=>{
          const mode=event.currentTarget.value
          if(isAgentMode(mode)) chat.setAgentMode(mode)
        }}>
        {agentModes.map(mode=><option key={mode}>{mode}</option>)}
      </select>}
      {chat?.busy ? <button type="button" onClick={chat.stop}>Stop</button> :
      <button disabled={!canSend} onMouseDown={event => event.preventDefault()}>
        <span style={mask(p,[6,6,6,5,4,4,3,2,1,0])}>Send ↑</span>
      </button>}
    </form>
  </section>
}
