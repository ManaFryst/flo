// Keep the provider's literal content for storage while withholding incomplete
// control tags from both visible channels across arbitrary chunk boundaries.
export function splitThinking(raw: string, separate = '') {
  let thinking = false, content = '', reasoning = separate
  const tokens = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|<\/?think>/gi
  let offset = 0
  function append(value: string) {
    if (thinking) reasoning += value
    else content += value
  }
  for (const match of raw.matchAll(tokens)) {
    append(raw.slice(offset, match.index))
    if (match[0][0] === '<') thinking = match[0][1] !== '/'
    else append(match[0])
    offset = match.index + match[0].length
  }
  const tail = raw.slice(offset)
  const last = tail.lastIndexOf('<')
  const partial = last >= 0 && ['<think>', '</think>'].some(tag => tag.startsWith(tail.slice(last).toLowerCase()))
  append(partial ? tail.slice(0, last) : tail)
  return { content, reasoning, thinking }
}
