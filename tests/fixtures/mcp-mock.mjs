import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema, ErrorCode, InitializeRequestSchema, ListToolsRequestSchema, McpError,
} from '@modelcontextprotocol/sdk/types.js'

const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const add = {
  name: 'add', description: 'Add two numbers.', inputSchema: object({ a: { type: 'number' }, b: { type: 'number' } }, ['a', 'b']),
}
const echo = {
  name: 'echo', description: 'Echo the supplied text.', inputSchema: object({ text: { type: 'string' } }, ['text']),
}
const wait = {
  name: 'wait', description: 'Wait for the supplied milliseconds.',
  inputSchema: object({ ms: { type: 'integer', minimum: 0, maximum: 5000 } }, ['ms']),
}
const change = { name: 'change_tools', description: 'Toggle the extra tool and announce a list change.', inputSchema: object() }
const fail = { name: 'fail', description: 'Return an MCP tool error.', inputSchema: object() }
const extra = { name: 'extra', description: 'Return a message from the extra tool.', inputSchema: object() }
const fixtureInfo = { name: 'Flo MCP mock', version: '1.0.0' }
const text = (text, isError) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })

function makeMcp(options = {}) {
  const capabilities = options.noTools ? {} : { tools: { listChanged: options.notify !== false } }
  const server = new Server(fixtureInfo, { capabilities })
  if (options.protocolVersion) {
    server.setRequestHandler(InitializeRequestSchema, async () => ({
      serverInfo: fixtureInfo, capabilities, protocolVersion: options.protocolVersion,
    }))
  }
  if (options.noTools) return server
  let showExtra = false
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    options.observe?.({ method: 'list', cursor: params?.cursor })
    if (params?.cursor === undefined) return { tools: [echo, add], nextCursor: '' }
    return {
      tools: [
        wait, change, fail,
        ...(showExtra ? [extra] : []),
        ...(options.stdioArgs ? [
          { name: 'launch_info', description: 'Report the fixture launch arguments.', inputSchema: object() },
          { name: 'disconnect', description: 'Exit this MCP fixture.', inputSchema: object() },
        ] : []),
      ],
      ...(options.cycle ? { nextCursor: '' } : {}),
    }
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const args = params.arguments ?? {}
    options.observe?.({ method: 'call', name: params.name })
    switch (params.name) {
      case 'echo': return text(String(args.text))
      case 'add': return text(String(Number(args.a) + Number(args.b)))
      case 'wait':
        try {
          await delay(Math.min(5000, Number(args.ms)), undefined, { signal })
        } catch {
          options.observe?.({ method: 'cancel', reason: signal.reason })
        }
        return text('Done waiting')
      case 'change_tools':
        showExtra = !showExtra
        await server.sendToolListChanged()
        return text('Tool list changed')
      case 'extra': return text('Extra fixture tool')
      case 'fail': return text('Fixture tool reported an error', true)
      case 'launch_info': return text(JSON.stringify({
        args: options.stdioArgs, cwd: process.cwd(), configured: process.env.FLO_MCP_FIXTURE_VALUE,
        inherited: process.env.FLO_MCP_PARENT_TEST_SECRET ?? null,
      }))
      case 'disconnect':
        setImmediate(() => process.exit(0))
        return new Promise(() => {})
      default: throw new McpError(ErrorCode.InvalidParams, 'Mock request rejected: internal-fixture-secret')
    }
  })
  return server
}

export async function startMockHttp({ port = 0, inspect, ...options } = {}) {
  const sessions = new Map()
  const server = createServer(async (req, res) => {
    try {
      let message
      if (req.method === 'POST') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        message = JSON.parse(Buffer.concat(chunks))
      }
      if (await inspect?.(req, res, message)) return
      if (req.url !== '/mcp') {
        res.writeHead(404).end()
        return
      }
      if (message?.method === 'initialize') {
        const mcp = makeMcp(options)
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          enableJsonResponse: true,
          onsessioninitialized: id => sessions.set(id, mcp),
          onsessionclosed: id => sessions.delete(id),
        })
        await mcp.connect(transport)
        await transport.handleRequest(req, res, message)
        return
      }
      const mcp = sessions.get(req.headers['mcp-session-id'])
      if (mcp) await mcp.transport.handleRequest(req, res, message)
      else res.writeHead(404).end()
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    async close() {
      await Promise.all([...sessions.values()].map(mcp => mcp.close()))
      const done = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await done
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'http') {
    const mock = await startMockHttp({ port: Number(args[0] ?? 8765) })
    console.log(mock.url)
    process.once('SIGTERM', () => void mock.close())
    process.once('SIGINT', () => void mock.close())
  } else if (mode === 'hang') {
    process.stdin.resume()
  } else {
    if (mode === 'broken') {
      process.stderr.write('internal-fixture-secret\n')
      process.exitCode = 1
    } else {
      await makeMcp({ stdioArgs: args, noTools: mode === 'no-tools', cycle: mode === 'cycle' }).connect(new StdioServerTransport())
    }
  }
}
