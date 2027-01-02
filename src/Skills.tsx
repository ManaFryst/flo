import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import type { SkillItem, SkillReview } from './skillTypes'
import './skills.css'

type Action = 'view' | 'approve' | 'reject' | 'disable' | 'delete'

export function Skills() {
  const [items, setItems] = useState<SkillItem[]>()
  const [review, setReview] = useState<SkillReview>()
  const [read, setRead] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const working = useRef(false)
  const mounted = useRef(false)
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const returnFocus = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (review) reviewHeading.current?.focus()
  }, [review])

  async function refresh() {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError('')
    setNotice('')
    setReview(undefined)
    setRead([])
    try {
      const next = await api<SkillItem[]>('skills')
      if (mounted.current) setItems(next)
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'Could not load skills.')
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => { mounted.current = false }
  }, [])

  async function act(action: Action, item: SkillItem) {
    if (working.current) return
    if (action === 'delete' && !confirm(`Delete ${item.status === 'draft' ? 'draft' : 'installed skill'} ${item.name}? This cannot be undone.`)) return
    working.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const body = { action, name: item.name, hash: item.hash, status: item.status }
      if (action === 'view') {
        const result = await api<SkillReview>('skills', body)
        if (mounted.current) { setReview(result); setRead([]) }
      } else {
        const result = await api<SkillItem[]>('skills', body)
        if (mounted.current) {
          setItems(result)
          setReview(undefined)
          setRead([])
          setNotice(`Skill ${action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'disable' ? 'disabled' : 'deleted'}.`)
        }
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not update skill. Refresh and try again.')
        setReview(undefined)
        setRead([])
      }
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const files = review ? [
    ...(review.previous ?? []).map((file, index) => ({ ...file, key: `previous-${index}`, group: 'Previous' })),
    ...review.files.map((file, index) => ({ ...file, key: `proposed-${index}`, group: 'Proposed' })),
  ] : []
  const canApprove = review && !review.stale && ['pending', 'draft', 'disabled'].includes(review.status)
    && review.files.length > 0 && files.every(file => read.includes(file.key))

  return <div className="skills">
    <div className="skills-heading"><h3>Skills</h3>
      <button type="button" disabled={busy} onClick={() => void refresh()}>Refresh skills</button>
    </div>
    <p>Skills are untrusted instructions and files. Approval lets the model list and load a skill. It grants no permissions. Names, descriptions and loaded content may be sent to your model provider.</p>
    <small>Manage skills locally. Paired devices can load approved skills but cannot manage them. Changes cancel the current run.</small>
    {busy && <small role="status">Working…</small>}
    {notice && <small role="status">{notice}</small>}
    {error && <small className="skills-error" role="alert">{error}</small>}
    {items && items.length === 0 && <p>No skills found. Ask Flo to create a skill, then refresh.</p>}
    {items?.map(item => <article className="skill-item" key={`${item.name}:${item.status}`}>
      <div className="skill-item-heading"><strong>{item.name} · {item.status === 'draft' ? 'Draft' : 'Installed'}</strong><span className="skill-status">{item.status}</span></div>
      <p>{item.description}</p>
      {item.localData && <small>Contains private context</small>}
      {item.status === 'invalid' && <small>Unsafe or invalid files require manual intervention.</small>}
      {item.status === 'draft' && <small>Rejecting removes this draft.</small>}
      {item.stale && <small>Installed skill changed. Reject this draft and draft again.</small>}
      {item.status === 'pending' && <small>Rejecting disables this pending change.</small>}
      {item.status !== 'invalid' && <div className="skill-actions">
        <button type="button" disabled={busy} onClick={e => { returnFocus.current = e.currentTarget; void act('view', item) }}>View &amp; review</button>
        {item.status === 'approved' && <button type="button" disabled={busy} onClick={() => void act('disable', item)}>Disable</button>}
        {(item.status === 'pending' || item.status === 'draft') && <button type="button" disabled={busy} onClick={() => void act('reject', item)}>Reject</button>}
        <button type="button" disabled={busy} onClick={() => void act('delete', item)}>Delete</button>
      </div>}
    </article>)}
    {review && <section className="skill-review" aria-label="Skill review">
      <div className="skills-heading"><h3 ref={reviewHeading} tabIndex={-1}>Review · {review.name} · {review.status === 'draft' ? 'Draft' : 'Installed'}</h3>
        <button type="button" onClick={() => { setReview(undefined); setRead([]); returnFocus.current?.focus() }}>Close review</button>
      </div>
      <p>Read all previous and proposed files below as plain text. Approval trusts these instructions; they can affect agent behavior and may be shared with your provider.</p>
      {review.stale && <small>Installed skill changed. Reject this draft and draft again.</small>}
      {review.previous && review.previous.length === 0 && <small>No previous files.</small>}
      {files.map(file => <div className="skill-file" key={file.key}>
        <h4>{file.group} · {file.path}</h4>
        <pre>{file.text}</pre>
        {!review.stale && ['pending', 'draft', 'disabled'].includes(review.status) && <label><input type="checkbox" checked={read.includes(file.key)}
          onChange={e => setRead(current => e.target.checked ? [...current, file.key] : current.filter(key => key !== file.key))}/>
          I have read this entire {file.group.toLowerCase()} file</label>}
      </div>)}
      {review.files.length === 0 && <small>No proposed files available to review.</small>}
      {review.status === 'invalid' && <small>Invalid skills cannot be approved here. Fix unsafe files manually and refresh.</small>}
      <div className="skill-actions">
        {!review.stale && ['pending', 'draft', 'disabled'].includes(review.status) && <button type="button" disabled={busy || !canApprove} onClick={() => void act('approve', review)}>Approve skill</button>}
        {(review.status === 'pending' || review.status === 'draft') && <button type="button" disabled={busy} onClick={() => void act('reject', review)}>Reject</button>}
      </div>
    </section>}
  </div>
}
