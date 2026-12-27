import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/space-mono/latin-400.css'
import '@fontsource/space-mono/latin-700.css'
import '@fontsource/work-sans/latin-400.css'
import './style.css'
import './workspace.css'
import { clamp, frameMs, mouthFrame, position, sample, useClock, useReducedMotion } from './motion'
import { question, installation } from './chat'
import { defaults, type Provider, type View } from './domain'
import { remoteMode, RemotePair } from './Remote'
import { api } from './api'
import { useStored } from './storage'
import { useChat } from './useChat'
import { PromptEditor, SettingsView } from './Settings'
import { ChatControls } from './ChatControls'
import { Landing } from './Landing'
import Capabilities from './Capabilities'
import { Conversation } from './Conversation'
import { DemoCursor } from './DemoCursor'

const demo = location.pathname === '/demo'
const framed = demo || location.pathname === '/presentation'
const example = [{ text: question, answer: installation, sent: 87 }]
const clock = () => performance.now() / frameMs

function App({shared:initialShared}:{shared?:Provider[]}) {
  const [shared, setShared] = useState(initialShared)
  const reduced = useReducedMotion()
  const input = useRef<HTMLTextAreaElement>(null)
  const [origin] = useState(clock)
  const [start, setStart] = useState<number | null>(null)
  const [exit, setExit] = useState<{ time: number; from: number } | null>(null)
  const [view, setView] = useState<View>('chat')
  const [stored, update, failed] = useStored('settings', () => defaults)
  const settings=shared ? {...stored,providers:shared.map(p=>{
    const choice=stored.providers.find(item=>item.id===p.id)?.model
    return choice && p.models.some(m=>m.id===choice)?{...p,model:choice}:p
  })} : stored
  const chat = useChat(settings)
  const [until, setUntil] = useState(0)
  const tick = useClock(demo || until > clock())
  const now = Math.max(tick, start ?? 0, exit?.time ?? 0)
  const frame = demo ? Math.max(0, now - origin) % 200 : -1
  const age = demo ? frame - 13 : start === null ? -1 : Math.max(0, now - start)
  const closing = demo ? frame >= 163 : exit !== null
  const active = age >= 0 && !closing
  const elapsed = demo ? frame - 163 : now - (exit?.time ?? 0)
  const from = exit?.from ?? 12
  const p = closing
    ? position(elapsed * 12 / Math.max(1, from), true, reduced) * from / 12
    : active ? position(age, false, reduced) : 0
  const turns = demo && frame >= 100 ? example : []
  const value = demo ? frame < 100
    ? question.slice(0, Math.round(sample(frame - 76,[0,1,2,3,6,7,9,10,11,16,16,17]))) : '' : chat.draft
  const hover = frame >= 9 && frame < 14 ? 'chat' : frame >= 159 && frame < 164 ? 'close' : ''

  function open(next: View) {
    setView(next)
    toggle()
  }
  function toggle() {
    if (demo) return
    const time = clock()
    if (active) {
      input.current?.blur()
      setExit({ time, from: p })
      setUntil(time + 14)
    } else {
      setStart(time - p)
      setExit(null)
      setUntil(time + 44)
    }
  }

  const focus = useCallback(() => input.current?.focus({ preventScroll: true }), [])
  const live = { chat, settings, update, focus, configure: () => setView('settings'),
    refreshModels: shared ? async () => setShared(await api<Provider[]>('providers')) : undefined }
  const progress = clamp((p - 5) / 7)
  const latest = chat.current.messages.at(-1)
  const speaking = latest?.role === 'assistant' && ['thinking', 'writing'].includes(latest.status)
  const mouth = demo ? mouthFrame(age, turns.at(-1)?.sent)
    : latest ? 4 : mouthFrame(age)

  useLayoutEffect(() => {
    if (active && !demo && view === 'chat') focus()
  }, [active, view])

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const resize = () => {
      document.body.style.height = `${viewport.height}px`
      document.body.style.top = `${viewport.offsetTop}px`
    }
    resize()
    viewport.addEventListener('resize', resize)
    viewport.addEventListener('scroll', resize)
    return () => {
      viewport.removeEventListener('resize', resize)
      viewport.removeEventListener('scroll', resize)
    }
  }, [])

  return <div className={framed ? 'frame' : 'full'}>
    {framed && <div className="chrome"><b/><b/><b/></div>}
    <main inert={demo} onKeyDown={e => { if (e.key === 'Escape' && active) toggle() }}>
      <Landing p={p} active={active} toggle={active ? toggle : () => open('chat')} open={open} hover={hover}
        speaking={!demo && active && view === 'chat' && !reduced && speaking}
        mouth={active && view === 'chat' && !reduced ? mouth : 4}/>
      {(active || p > 0) && view === 'chat' && <>
        {!demo && <div inert={!active} style={{ opacity: progress }}><ChatControls {...live}/></div>}
        <Conversation {...{ p, age, turns, input, reduced }} change={chat.change}
          send={() => { if (!demo) { void chat.send(); focus() } }}
          live={demo ? undefined : live} draft={value} disabled={!active}/>
      </>}
      {(active || p > 0) && view !== 'chat' && <div className="workspace" inert={!active}
        style={{ transform: `translateY(${(1-progress)*4}em)`, clipPath: `inset(0 ${(1-progress)*100}% 0 0)` }}>
        {view === 'capabilities' ? <Capabilities/> : view === 'prompt' ? <PromptEditor {...{ settings, update }}/> : <SettingsView {...{ settings, update }}/>}
      </div>}
      {(failed || chat.failed) && <div role="alert" className="warning">Storage unavailable or full. Changes may not persist.</div>}
      {demo && !reduced && <DemoCursor frame={frame}/>}
    </main>
  </div>
}

document.fonts.ready.then(async () => {
  const root=createRoot(document.getElementById('root')!)
  if(remoteMode()==='pair') return root.render(<RemotePair/>)
  if(remoteMode()==='paired') {
    try {return root.render(<App shared={await api<Provider[]>('providers')}/>)}
    catch {return root.render(<main><button onClick={()=>location.reload()}>Connection lost. Reload Flo</button></main>)}
  }
  root.render(<App/>)
})
