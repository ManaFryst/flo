import type { Element, ElementContent, Root, Text } from 'hast'
import type { Source } from './agentTypes'

export function safeSources(sources?: readonly Source[]): Map<number, Source> {
  const valid = new Map<number, Source>()
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || !Number.isSafeInteger(source.id) || source.id < 1 || valid.has(source.id)) continue
    if (typeof source.provider !== 'string' || typeof source.retrieved !== 'string') continue
    if (typeof source.url !== 'string' || !/^https?:\/\/[^/]/i.test(source.url) || /[\s\\]/.test(source.url)) continue
    try {
      const url = new URL(source.url)
      if (url.username || url.password) continue
      valid.set(source.id, {
        id: source.id, url: url.href, provider: source.provider, retrieved: source.retrieved,
        title: typeof source.title === 'string' ? source.title : undefined,
        published: typeof source.published === 'string' ? source.published : undefined,
      })
    } catch {
      // Malformed source URLs cannot become citation links.
    }
  }
  return valid
}

export function linkCitations({ sources, markdown }: { sources: ReadonlyMap<number, Source>; markdown: string }) {
  return (root: Root) => {
    if (!sources.size) return

    function cite(node: Text): ElementContent[] {
      const matches = [...node.value.matchAll(/\[([1-9]\d*)\]/g)]
      if (!matches.length) return [node]
      const { start, end } = node.position ?? {}
      if (start?.offset === undefined || end?.offset === undefined) return [node]

      // The parser decodes backslash escapes and character references in
      // text. Only link markers that can be matched to literal input.
      const raw = markdown.slice(start.offset, end.offset)
      const literals = [...raw.matchAll(/(\\*)\[([1-9]\d*)(\\?)\]/g)]
      if (matches.length !== literals.length || matches.some((match, i) => match[1] !== literals[i][2])) return [node]

      const children: ElementContent[] = []
      let cursor = 0
      for (const [i, match] of matches.entries()) {
        const source = sources.get(Number(match[1]))
        const [literal, backslashes, , escapedEnd] = literals[i]
        if (!source || backslashes.length % 2 || escapedEnd) continue
        const before = raw[literals[i].index - 1]
        const after = raw[literals[i].index + literal.length]
        if (before === '!' || before === '[' || after === ']' || after === '(') continue
        if (cursor < match.index) children.push({ type: 'text', value: node.value.slice(cursor, match.index) })
        children.push({
          type: 'element', tagName: 'a',
          properties: { href: source.url, className: ['citation'], ariaLabel: `Source ${source.id}` },
          children: [{ type: 'text', value: match[0] }],
        })
        cursor = match.index + match[0].length
      }
      if (!cursor) return [node]
      if (cursor < node.value.length) children.push({ type: 'text', value: node.value.slice(cursor) })
      return children
    }

    function visit(node: Element) {
      if (node.tagName === 'a' || node.tagName === 'code' || node.tagName === 'pre') return
      node.children = node.children.flatMap(child => {
        if (child.type === 'text') return cite(child)
        if (child.type === 'element') visit(child)
        return [child]
      })
    }

    for (const child of root.children) if (child.type === 'element') visit(child)
  }
}
