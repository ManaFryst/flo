export async function endpoint(path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'X-Flo': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(data?.error || `Local service returned ${response.status}.`)
  }
  return response
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  return (await endpoint(path, body)).json()
}
