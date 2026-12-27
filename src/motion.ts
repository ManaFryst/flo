import { useEffect, useState } from 'react'

// Times are expressed in reference frames. Interpolate movement between
// samples, but change character masks in discrete steps.
export const frameMs = 40
export const clamp = (x: number) => Math.min(1, Math.max(0, x))

// The reference mouth moves only while characters are appearing.
export function mouthFrame(age: number, sent?: number) {
  const t = Math.floor(sent === undefined ? age : age - sent)
  if (sent !== undefined) return t >= 22 && t < 34 ? (t - 22) % 5 : 4
  if (t >= 17 && t < 21) return t - 17
  return t >= 30 && t < 42 ? (t - 30) % 5 : 4
}

export function sample(t: number, values: number[]) {
  const index = Math.max(0, Math.min(t, values.length - 1))
  const i = Math.floor(index)
  return values[i] + (index - i) * (values[Math.ceil(index)] - values[i])
}

export function useClock(running: boolean) {
  const [now, setNow] = useState(performance.now())
  useEffect(() => {
    if (!running) return
    let id: number
    function tick(time: number) {
      setNow(time)
      id = requestAnimationFrame(tick)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [running])
  return now / frameMs
}

export function useReducedMotion() {
  const [query] = useState(() => matchMedia('(prefers-reduced-motion: reduce)'))
  const [reduced, setReduced] = useState(query.matches)
  useEffect(() => {
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [query])
  return reduced
}

export function position(t: number, closing: boolean, reduced: boolean) {
  if (reduced) return closing ? 0 : 12
  return closing
    ? sample(t, [12, 11, 9, 8, 7, 6.5, 6, 4, 3, 2, 1, .5, 0])
    : 12 * clamp(t / 12)
}

export const barProgress = (p: number, closing = false) =>
  sample(p, closing ? [0, 6, 10, 14, 19, 25, 30, 41, 46, 50, 53, 55, 55]
    : [0, 1, 6, 10, 14, 19, 25, 36, 41, 46, 50, 53, 55]) / 55

export function mask(p: number, cuts: number[], fromRight = false) {
  const cut = sample(Math.round(p), cuts)
  const amount = `${cut}ch`
  return { clipPath: fromRight ? `inset(-1em ${amount} -1em 0)` : `inset(-1em 0 -1em ${amount})` }
}
