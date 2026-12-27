import { barProgress, mask, sample, useClock } from './motion'
import type { View } from './domain'

const lift = (n: number) => ({ transform: `translateY(${-n / 35}em)` })

function Headline({ p }: { p: number }) {
  const left = sample(p, [0, 0, 1, 3, 6, 10, 15, 30, 40, 50, 59, 66, 70])
  const right = sample(p, [0, 0, 2, 5, 9, 14, 22, 43, 56, 69, 82, 93, 100])
  const lines = [
    'The text about the fact that we got to bots,',
    'and not just bots, but synthetic crypto-currency',
    'traders on artificial intelligence can do.',
  ]
  const copy = lines.join('')
  const fragments = ['', 'text', 'that', 'to bots', 'nd not', 'bots, but', 'synthetic',
    'ncy', 'on artificial', 'ial intell', 'igence', 'do.', '']
  const step = Math.round(p)
  const offset = step === 12 ? copy.length : copy.indexOf(fragments[step])
  return <section className="intro">
    <h1 aria-label="I'm cool, but I want to: be better">
      <span style={{ ...lift(left), ...mask(p, [0,0,4,5,7,9]) }}>I'm cool,</span>
      <span style={{ ...lift(left), ...mask(p, [0,0,0,0,0,0,1,6,6,8,11,11,14]) }}>but I want to:</span>
      <span className="better" style={{ ...lift(right), ...mask(p, [0,0,1,3,3,3,4,5,6,7,7,8,9]) }}>be better</span>
    </h1>
    <p style={{ transform: `translateY(calc(${-right / 35} * var(--large)))` }}>
      {lines.map((text, i) => {
        const start = Math.max(0, offset - lines.slice(0, i).join('').length)
        return <span key={text}><i>{text.slice(0, start)}</i>{text.slice(start)} </span>
      })}
    </p>
  </section>
}

async function share() {
  try {
    if (navigator.share) await navigator.share({ url: location.href })
    else await navigator.clipboard.writeText(location.href)
  } catch { /* Dismissed or unavailable in this browser. */ }
}

type Props = {
  p: number
  active: boolean
  toggle: () => void
  open: (view: View) => void
  hover: string
  mouth: number
  speaking: boolean
}

function Face({ mouth, speaking }: Pick<Props, 'mouth' | 'speaking'>) {
  const tick = useClock(speaking)
  return <strong aria-label="+_+">+<span className="mouth" data-frame={speaking ? Math.floor(tick) % 5 : mouth}>_</span>+</strong>
}

export function Landing({ p, active, toggle, open, hover, mouth, speaking }: Props) {
  const shift = barProgress(p, !active) * 3.75
  const slide = { transform: `translateY(${-shift}em)` }
  const removed = Math.round(sample(p, active ? [0,0,1,3,6,10,15,19,22,25,27,29,30]
    : [0,8,8,8,16,18,19,30,30,30,30,30,30]))
  return <>
    <header>
      <Face mouth={mouth} speaking={speaking}/>
      {p < 12 && <span className="arrow" style={slide}>↑</span>}
      {p < 12 && <button className="share" disabled={active} style={slide} onClick={share}>Share</button>}
      <button className={`close ${hover === 'close' ? 'hover' : ''}`} disabled={!active}
        style={{ transform: `translateY(${3.75 - shift}em)` }} onClick={toggle}>
        <span style={mask(p,[7,6,6,5,5,4,4,3,3,2,1,1,0])}>Close ×</span>
      </button>
    </header>
    {p < 12 && <div className="landing" inert={active}>
      <Headline p={p}/>
      <nav style={slide}>
        {!document.querySelector('meta[name="flo-remote"]') && <button onClick={() => open('capabilities')} style={mask(0,[Math.max(0, removed - 19) * 12 / 11],true)}>Capabilities</button>}
        <button onClick={() => open('prompt')} style={mask(0,[Math.max(0, removed - 8) * 13 / 11],true)}>System Prompt</button>
        <button onClick={() => open('settings')} style={mask(0,[removed],true)}>Settings</button>
      </nav>
      <span className="arrow down" style={{ ...slide, opacity: 1 - p / 9 }}>↓</span>
      <button className={`chat ${hover === 'chat' ? 'hover' : ''}`} style={slide} onClick={toggle}>
        <span style={mask(p,[0,0,1,1,1,2,2,3,3,4,4,4,5])}>Chat|</span>
      </button>
    </div>}
  </>
}
