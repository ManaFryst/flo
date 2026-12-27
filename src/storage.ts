import { useEffect, useRef, useState } from 'react'

const prefix = 'personal-chat.v1.'

// Keys are tab-scoped and bound to the exact destination that was saved.
export const credentials = {
  read(id: string, url: string) {
    let item
    try { item = sessionStorage.getItem(prefix + id) } catch { return '' }
    if (!item) return ''
    try {
      const entry = JSON.parse(item)
      return entry.url === url ? entry.key as string : ''
    } catch { return '' }
  },
  save(id: string, url: string, key: string) {
    if (key) sessionStorage.setItem(prefix + id, JSON.stringify({ url, key }))
    else sessionStorage.removeItem(prefix + id)
  },
}

export function useStored<T>(name: string, initial: () => T, restore?: (data: T) => T) {
  const key = prefix + name
  const invalid = useRef(false)
  const [value, set] = useState(() => {
    try {
      const saved = localStorage.getItem(key)
      if (!saved) return initial()
      const data = JSON.parse(saved)
      return restore ? restore(data) : data as T
    } catch {
      invalid.current = true
      return initial()
    }
  })
  const [failed, fail] = useState(invalid.current)
  const latest = useRef(value)
  const pending = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (invalid.current || latest.current === value) return
    latest.current = value
    if (pending.current !== undefined) return
    // Throttle history writes without postponing them for an entire long stream.
    pending.current = window.setTimeout(() => {
      pending.current = undefined
      try {
        localStorage.setItem(key, JSON.stringify(latest.current))
        fail(false)
      } catch { fail(true) }
    }, name === 'history' ? 250 : 0)
  }, [key, name, value])
  useEffect(() => {
    const save = () => {
      if (pending.current === undefined) return
      try { localStorage.setItem(key, JSON.stringify(latest.current)) } catch { fail(true) }
    }
    window.addEventListener('pagehide', save)
    return () => {
      save()
      clearTimeout(pending.current)
      window.removeEventListener('pagehide', save)
    }
  }, [key])
  return [value, set, failed] as const
}
