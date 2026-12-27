import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { Service } from './service.ts'
import { Remote } from './remote.ts'

const arg = process.argv.indexOf('--port')
const port = Number(arg >= 0 ? process.argv[arg + 1] : process.env.PORT || 5173)
const service = new Service()
service.remote = new Remote(service,service.journal.files)
const mime: Record<string,string> = {
  '.html':'text/html', '.css':'text/css', '.js':'text/javascript', '.woff2':'font/woff2',
  '.woff':'font/woff', '.svg':'image/svg+xml', '.png':'image/png', '.ttf':'font/ttf',
}
const server = createServer(async (req, res) => {
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  if (req.headers.host !== `127.0.0.1:${port}`) return res.writeHead(403).end()
  if (req.url?.startsWith('/api/')) return service.handle(req, res)
  if (vite) return vite.middlewares(req, res)
  const path = req.url?.split('?')[0] ?? ''
  const file = ['/', '/demo', '/presentation'].includes(path) ? '/index.html' : path
  if (file !== '/index.html' && !/^\/assets\/[\w.-]+$/.test(file)) return res.writeHead(404).end()
  try {
    const bytes = await readFile('dist' + file)
    res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream')
    res.end(bytes)
  } catch { res.writeHead(404).end() }
})
const vite = process.argv.includes('--dev') ? await (await import('vite')).createServer({
  server: { middlewareMode: true, hmr: { server }, cors: false },
}) : undefined
server.listen(port, '127.0.0.1', () => {
  console.log(`Flo http://127.0.0.1:${port}/`)
  void service.builtins.ready.then(()=>service.remote?.restore())
})
async function shutdown() {
  server.close()
  await service.close()
  await vite?.close()
  server.closeAllConnections()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
