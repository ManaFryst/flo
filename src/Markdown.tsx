import { memo, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import gfm from 'remark-gfm'
import math from 'remark-math'
import remend from 'remend'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import hljs from 'highlight.js/lib/common'
import type { Element, Root } from 'hast'
import type { Source } from './agentTypes'
import { linkCitations } from './citations'
import { Copy } from './Copy'
import { Preview, type Block, canView } from './Preview'

// Normalize alternate TeX delimiters only in prose. Preserve the actual
// response for history, copy and requests, including incomplete code fences.
function prepare(source: string, streaming: boolean) {
  const protectedText = /(^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^\s*\2[ \t]*$|[\s\S]*$(?![\s\S]))|`+[^`\n]+`+)/gm
  const prose = (text: string) => text
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, expr) => `$${expr.trim()}$`)
    .replace(/\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g,
      (_, a, b) => `\n\n$$\n${(a ?? b).trim()}\n$$\n\n`)
  let result = '', pos = 0
  for (const m of source.matchAll(protectedText)) {
    result += prose(source.slice(pos, m.index)) + m[0]
    pos = m.index + m[0].length
  }
  const tail = source.slice(pos)
  return result + prose(streaming ? remend(tail, { linkMode: 'text-only', katex: false }) : tail)
}

type CodeNode = Element & { block?: Block; siblings?: Block[]; streaming?: boolean }
function collectCode(options: { streaming: boolean }) {
  return (root: Root) => {
    const blocks: Block[] = []
    function visit(node: CodeNode) {
      const child = node.children[0]
      if (node.tagName === 'pre' && child?.type === 'element' && child.tagName === 'code') {
        const classes = String(child.properties.className ?? '').split(',')
        const text = child.children[0]
        const code = text?.type === 'text' ? text.value.replace(/\n$/, '') : ''
        const lang = classes.find(x => x.startsWith('language-'))?.slice(9).toLowerCase() || 'text'
        node.block = { lang: classes.includes('math-display') ? 'tex-display' : lang, code }
        node.siblings = blocks
        node.streaming = options.streaming
        blocks.push(node.block)
      }
      for (const c of node.children) if (c.type === 'element') visit(c)
    }
    for (const c of root.children) if (c.type === 'element') visit(c)
  }
}
function Formula({ text, display = false }: { text: string; display?: boolean }) {
  try {
    const html = katex.renderToString(text, { displayMode: display, trust: false, throwOnError: false,
      strict: 'ignore', maxSize: 25, maxExpand: 500, errorColor: '#aaa' })
    return <span className="formula"><span dangerouslySetInnerHTML={{ __html: html }}/>
      {display && <Copy label="Copy LaTeX" text={text}/>}</span>
  } catch { return <code>{text}</code> }
}

const Highlight = memo(function Highlight({ lang, code }: Block) {
  if (!hljs.getLanguage(lang) || code.length > 60000) return <code>{code}</code>
  const html = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
  return <code dangerouslySetInnerHTML={{ __html: html }}/>
})
function CodeBlock({ block, siblings, streaming }: { block: Block; siblings: Block[]; streaming?: boolean }) {
  const [open, set] = useState(false)
  return <div className="codeblock">
    <div className="tools"><small>{block.lang}</small>
      {canView(block.lang) && <button disabled={streaming} onClick={() => set(true)}>
        {streaming ? 'Waiting for code…' : 'View'}
      </button>}
      <Copy text={block.code}/>
    </div>
    <pre><Highlight {...block}/></pre>
    {open && <Preview block={block} siblings={siblings} close={() => set(false)}/>}
  </div>
}

function SafeImage({ src, alt }: { src?: string; alt?: string }) {
  const [show, set] = useState(false)
  if (!src || !/^https?:\/\//i.test(src)) return alt
  return show ? <img loading="lazy" referrerPolicy="no-referrer" crossOrigin="anonymous" src={src} alt={alt}/>
    : <button className="load-image" onClick={() => set(true)}>Load image · <bdi dir="ltr">{src}</bdi></button>
}
const components: Components = {
  a: ({ href, children, className, 'aria-label': label }) => href && /^(https?:\/\/|mailto:)/i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer" className={className} aria-label={label}>{children}</a>
    : <>{children}</>,
  img: ({ src, alt }) => <SafeImage key={String(src)} src={typeof src === 'string' ? src : undefined} alt={alt}/>,
  table: ({ children }) => <div className="table"><table>{children}</table></div>,
  code: ({ className, children }) => className?.includes('math-inline')
    ? <Formula text={String(children)}/> : <code>{children}</code>,
  pre: ({ node, children }) => {
    const { block, siblings, streaming } = node as CodeNode
    if (!block || !siblings) return <pre>{children}</pre>
    return block.lang === 'tex-display' ? <Formula display text={block.code}/>
      : <CodeBlock block={block} siblings={siblings} streaming={streaming}/>
  },
}
export const RichText = memo(function RichText({ text, streaming = false, sources }: {
  text: string; streaming?: boolean; sources?: ReadonlyMap<number, Source>
}) {
  const markdown = prepare(text, streaming)
  return <div className="markdown">
    <Markdown skipHtml remarkPlugins={[gfm, math]}
      rehypePlugins={sources?.size ? [[collectCode, { streaming }], [linkCitations, { sources, markdown }]]
        : [[collectCode, { streaming }]]} components={components}>
      {markdown}
    </Markdown>
  </div>
})
