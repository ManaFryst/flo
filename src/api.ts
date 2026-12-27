export async function endpoint(path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'X-Flo': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  })
  if (!response.ok) {
    if (response.status===401 && document.querySelector('meta[name="flo-remote"][content="paired"]')) {
      location.reload()
      throw new Error('Session expired. Pair this browser again.')
    }
    const data = await response.json().catch(() => null)
    throw new Error(data?.error || `Local service returned ${response.status}.`)
  }
  return response
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  return (await endpoint(path, body)).json()
}
