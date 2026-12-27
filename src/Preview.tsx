import { useEffect, useRef, useState } from 'react'
import { RichText } from './Markdown'
import { Copy } from './Copy'

export type Block = { lang: string; code: string }
const web = ['html', 'css', 'javascript', 'js']
export const canView = (lang: string) => [...web, 'md', 'markdown', 'json', 'svg', 'mermaid'].includes(lang)
const policy = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; worker-src 'none';`
const meta = (frames: string) => `<meta http-equiv="Content-Security-Policy" content="${policy} frame-src ${frames}"><meta name="referrer" content="no-referrer">`
const script = (code: string) => `<script>${code.replace(/<\/script/gi, '<\\/script')}</script>`
const literal = (code: string) => JSON.stringify(code).replace(/</g, '\\u003c')

// The outer sandbox also restricts navigations by the inner document. Neither
// has same-origin privileges. Only the selected blocks cross this boundary.
function isolated(html: string) {
  const inner = `<!doctype html>${meta("'none'")}<style>body{font-family:system-ui;overflow-wrap:anywhere}</style>${html}`
  const escaped = inner.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  return `<!doctype html>${meta('about:')}<style>*{border:0;margin:0}iframe{display:block;width:100%;height:100vh}</style><iframe title="Output" sandbox="allow-scripts" srcdoc="${escaped}"></iframe>`
}

// Report failures inside the opaque frame. No bridge to the parent or
// network access is needed, even when an imported module fails to load.
const diagnostics = script(`(() => {
  let notice
  function report(message) {
    if (!notice) {
      notice = document.createElement('div')
      notice.setAttribute('role', 'status')
      notice.style.cssText = 'position:fixed;bottom:0;left:0;right:0;z-index:2147483647;padding:12px;background:#191919;color:#eee;font:14px/1.5 system-ui;overflow-wrap:anywhere;max-height:35vh;overflow:auto'
    }
    notice.textContent = message
    ;(document.body || document.documentElement).append(notice)
  }
  addEventListener('securitypolicyviolation', event => {
    if (event.effectiveDirective.startsWith('script-src') || event.effectiveDirective === 'connect-src') {
      report('Preview blocked a script or network request. Ask for self-contained HTML with inline JavaScript and CSS, without external imports or fetches.')
    }
  })
  addEventListener('error', event => {
    if (event.message) report(event.message)
    else if (event.target instanceof HTMLScriptElement) report('Script unavailable. Use inline JavaScript in this preview.')
  }, true)
  addEventListener('unhandledrejection', event => report('Script failed: ' + String(event.reason)))
  console.log = (...args) => {
    const line = document.createElement('pre')
    line.textContent = args.join(' ')
    ;(document.body || document.documentElement).append(line)
  }
  addEventListener('load', () => {
    if (notice) { document.body?.append(notice); return }
    if (!document.body || document.body.innerText.trim()) return
    if (document.body.querySelector('canvas,svg,img,video,audio,input,button,textarea,select')) return
    if (Array.from(document.body.children).some(el => el.getBoundingClientRect().height)) return
    report('No visible HTML output. Check Source for incomplete markup or missing scripts.')
  })
})()`)

async function page(blocks: Block[]) {
  const { lang, code } = blocks[0]
  if (lang === 'mermaid') {
    const { default: library } = await import('mermaid/dist/mermaid.min.js?raw')
    return isolated(`<div id="diagram"></div>${script(library)}${script(`
      mermaid.initialize({ startOnLoad:false, securityLevel:'strict' })
      mermaid.render('chart', ${literal(code)}).then(({svg})=>{
        document.getElementById('diagram').innerHTML=svg
      }).catch(()=>document.body.textContent='Unable to render diagram.')
    `)}`)
  }
  if (lang === 'svg') {
    const { default: purify } = await import('../node_modules/dompurify/dist/purify.min.js?raw')
    return isolated(`<body>${script(purify)}${script(`document.body.innerHTML=DOMPurify.sanitize(${literal(code)},{
      USE_PROFILES:{svg:true,svgFilters:true},FORBID_TAGS:['foreignObject','a','animate','set']
    })`)}`)
  }
  const css = blocks.filter(b => b.lang === 'css').map(b => b.code).join('\n')
  const html = blocks.filter(b => b.lang === 'html').map(b => b.code).join('\n')
  const js = blocks.filter(b => ['js','javascript'].includes(b.lang)).map(b => script(b.code)).join('')
  const sample = '<small>CSS sample</small><main><h1>Heading</h1><p>Sample paragraph.</p><button>Button</button></main>'
  const documentStart = /^\s*(?:<!doctype\s|<html\b|<head\b)/i.test(html) ? '' : '<body>'
  return isolated(`<style>${css.replace(/<\/style/gi, '<\\/style')}</style>${diagnostics}${documentStart}${html || (css ? sample : '<div id="app"></div>')}${js}`)
}

function Data({ value, name }: { value: unknown; name?: string }) {
  const [expanded, expand] = useState(name === undefined)
  const label = name === undefined ? '' : `${name}: `
  if (!value || typeof value !== 'object') return <div>{label}{JSON.stringify(value)}</div>
  return <details open={expanded} onToggle={event => expand(event.currentTarget.open)}>
    <summary>{label}{Array.isArray(value) ? `[${value.length}]` : `{${Object.keys(value).length}}`}</summary>
    {expanded && Object.entries(value).map(([key, child]) => <Data key={key} name={key} value={child}/>)}
  </details>
}
function Json({ code }: { code: string }) {
  try { return <Data value={JSON.parse(code)}/> } catch { return <>Incomplete or invalid JSON.</> }
}
function Output({ blocks }: { blocks: Block[] }) {
  const [doc, set] = useState('')
  const { lang, code } = blocks[0]
  useEffect(() => {
    let live = true
    if (web.includes(lang) || lang === 'svg' || lang === 'mermaid') {
      page(blocks).then(html => { if (live) set(html) }).catch(() => set('Preview unavailable.'))
    }
    return () => { live = false }
  }, [blocks, lang])
  if (lang === 'json') return <div className="data"><Json code={code}/></div>
  if (lang === 'md' || lang === 'markdown') return <RichText text={code}/>
  return <iframe title="Isolated preview" sandbox="allow-scripts" referrerPolicy="no-referrer"
    allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; payment 'none'; usb 'none'"
    srcDoc={doc}/>
}
export function Preview({ block, siblings, close }: { block: Block; siblings: Block[]; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [source, show] = useState(false)
  const [mobile, size] = useState(false)
  const [version, restart] = useState(0)
  // Keep the chosen document stable when resizing the dialog. Other HTML
  // examples in the same answer often contain conflicting IDs and scripts.
  const [related] = useState(() => siblings.filter(b =>
    web.includes(b.lang) && (b.lang !== 'html' || block.lang !== 'html' || b === block)))
  const [single] = useState([block])
  const together = web.includes(block.lang) && related.length > 1
  const [combined, combine] = useState(together)
  const blocks = combined ? related : single
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="preview" onCancel={close} aria-label="Code preview"
    onKeyDown={e => e.stopPropagation()}>
    <div className="tools">
      <button aria-pressed={!source} onClick={() => show(false)}>Preview</button>
      <button aria-pressed={source} onClick={() => show(true)}>Source</button>
      {together && <button onClick={() => combine(!combined)}>{combined ? 'Single block' : 'Combine'}</button>}
      <button onClick={() => { restart(version + 1); show(false) }}>Refresh</button>
      <button onClick={() => size(!mobile)}>{mobile ? 'Desktop' : 'Mobile'}</button>
      <button onClick={close}>Close ×</button>
    </div>
    <div className={`output ${mobile ? 'narrow' : ''}`}>
      {source ? blocks.map(({ lang, code }, i) => <div className="codeblock" key={i}>
        <div className="tools"><small>{lang}</small><Copy text={code}/></div><pre>{code}</pre>
      </div>) : <Output key={`${version}-${combined}`} blocks={blocks}/>}
    </div>
  </dialog>
}
