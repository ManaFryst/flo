import { useState } from 'react'

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [feedback, set] = useState('')
  return <button onClick={async () => {
    try { await navigator.clipboard.writeText(text); set('Copied') }
    catch { set('Copy failed') }
    setTimeout(() => set(''), 1400)
  }}>{feedback || label}</button>
}
