import { useEffect, useRef, useState } from 'react'
import { endpoint } from './api'
import type { MediaRef } from './domain'

function Preview({ item, label }: { item: MediaRef; label: string }) {
  const holder = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const video = item.type.startsWith('video/')

  useEffect(() => {
    const request = new AbortController()
    let objectUrl = ''
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting) || request.signal.aborted) return
      observer.disconnect()
      void endpoint(`media/${encodeURIComponent(item.hash)}`, undefined, request.signal)
        .then(response => response.blob())
        .then(blob => {
          if (request.signal.aborted) return
          objectUrl = URL.createObjectURL(blob)
          setUrl(objectUrl)
        }).catch(() => {
          if (!request.signal.aborted) setUnavailable(true)
        })
    })
    observer.observe(holder.current!)
    return () => {
      observer.disconnect()
      request.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [item.hash])

  return <div className="attachment-preview" ref={holder}>
    {unavailable ? <span>{label} unavailable</span> : !url ? <span>{label} · loading…</span> :
      video ? <video aria-label={label} src={url} controls playsInline preload="metadata" onError={() => setUnavailable(true)}/> :
      <img alt={label} src={url} onError={() => setUnavailable(true)}/>}
  </div>
}

export function Attachments({ items, remove }: { items: MediaRef[]; remove?: (index: number) => void }) {
  if (!items.length) return null
  return <ul className={`attachments${remove ? ' draft-attachments' : ''}`} aria-label={remove ? 'Draft attachments' : 'Attachments'}>
    {items.map((item, index) => {
      const label = `${item.type.startsWith('video/') ? 'Video' : 'Image'} ${index + 1}`
      return <li key={`${item.hash}-${index}`}>
        <Preview item={item} label={label}/>
        {remove && <button type="button" aria-label={`Remove ${label.toLowerCase()}`}
          title={`Remove ${label.toLowerCase()}`} onClick={() => remove(index)}>×</button>}
      </li>
    })}
  </ul>
}
