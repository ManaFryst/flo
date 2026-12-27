import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { destinationFetch, validateDestination } from './network.ts';

export type McpConfig = {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  token?: string;
  headers?: Record<string, string>;
  timeout: number;
  enabled: boolean;
};

export type Discovered = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

type McpConnection = {
  list: () => Promise<Discovered[]>;
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number) => Promise<unknown>;
  close: () => Promise<void>;
};

const maxTimeoutMs = 2 ** 31 - 1;
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const blockedHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect',
  'accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id',
  'cookie', 'cookie2', 'referer',
]);

function requiredText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validTimeout(ms: number): boolean {
  return Number.isFinite(ms) && ms >= 1 && ms <= maxTimeoutMs;
}

function httpUrl(value: unknown): URL {
  if (!requiredText(value) || value !== value.trim() || !/^https?:\/\//i.test(value) || value.includes('#')) {
    throw new Error('Invalid MCP server URL.');
  }
  try {
    const url = validateDestination(value);
    if (url.username || url.password) throw new Error();
    return url;
  } catch {
    throw new Error('Invalid MCP server URL.');
  }
}

export function validateConfig(config: McpConfig): void {
  if (!isRecord(config) || !requiredText(config.id) || !requiredText(config.name) || typeof config.enabled !== 'boolean') {
    throw new Error('Invalid MCP server configuration.');
  }
  if (typeof config.timeout !== 'number' || !validTimeout(config.timeout * 1000)) {
    throw new Error('Invalid MCP server timeout.');
  }
  if (config.transport === 'stdio') {
    if (!requiredText(config.command)) throw new Error('Invalid MCP server command.');
    if (config.cwd !== undefined && !requiredText(config.cwd)) throw new Error('Invalid MCP working directory.');
    if (config.args !== undefined && (!Array.isArray(config.args) || ![...config.args].every(
      arg => typeof arg === 'string' && !arg.includes('\0'),
    ))) {
      throw new Error('Invalid MCP command arguments.');
    }
    if (config.env !== undefined && (!isRecord(config.env) || !Object.entries(config.env).every(
      ([key, value]) => /^[a-z_][a-z0-9_]*$/i.test(key) && typeof value === 'string' && !value.includes('\0'),
    ))) {
      throw new Error('Invalid MCP environment variables.');
    }
    return;
  }
  if (config.transport !== 'http') throw new Error('Invalid MCP transport.');
  httpUrl(config.url);
  if (config.token !== undefined && config.token !== '' && (
    typeof config.token !== 'string' || !/^[a-z0-9._~+/-]+=*$/i.test(config.token)
  )) {
    throw new Error('Invalid MCP bearer token.');
  }
  if (config.headers === undefined) return;
  if (!isRecord(config.headers)) throw new Error('Invalid MCP request headers.');
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(config.headers)) {
    const normalized = key.toLowerCase();
    if (!headerName.test(key) || blockedHeaders.has(normalized) || seen.has(normalized)
      || (normalized === 'authorization' && config.token)
      || typeof value !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
      throw new Error('Invalid MCP request headers.');
    }
    seen.add(normalized);
  }
}

function operationError(error: unknown, fallback: string): Error {
  if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
    return new Error('MCP server authentication failed. OAuth is not supported.');
  }
  if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
    return new Error('MCP request timed out.');
  }
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) {
    return new Error('MCP connection closed.');
  }
  return new Error(fallback);
}

export async function connectMcp(config: McpConfig, changed: () => void, closed: () => void): Promise<McpConnection> {
  validateConfig(config);
  const timeout = config.timeout * 1000;
  const client = new Client({ name: 'Flo', version: '0.3.0' }, { enforceStrictCapabilities: true });
  let http: StreamableHTTPClientTransport | undefined;
  let callTimeout = timeout;
  let transport: StreamableHTTPClientTransport | StdioClientTransport;
  if (config.transport === 'http') {
    const url = httpUrl(config.url);
    const fetchAtDestination = destinationFetch(url.href);
    const headers = new Headers(config.headers);
    if (config.token) headers.set('authorization', `Bearer ${config.token}`);
    http = new StreamableHTTPClientTransport(url, {
      requestInit: { headers, redirect: 'error' },
      fetch: (input, init) => {
        // Bound the HTTP exchange too: the SDK's request timer only settles JSON-RPC.
        const method = init?.method;
        const signal = method === 'GET' ? init?.signal : AbortSignal.any([
          AbortSignal.timeout(Math.floor(method === 'DELETE' ? Math.min(timeout, 2000) : callTimeout)),
          ...(init?.signal ? [init.signal] : []),
        ]);
        return fetchAtDestination(input, { ...init, redirect: 'error', signal });
      },
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
    transport = http;
  } else {
    transport = new StdioClientTransport({
      command: config.command!,
      args: config.args,
      cwd: config.cwd,
      env: config.env,
      stderr: 'ignore',
    });
  }

  // The SDK starts closing on handshake failure without awaiting transport cleanup.
  // Share that cleanup with callers so concurrent closes wait for the same shutdown.
  const closeTransport = transport.close.bind(transport);
  let transportClosing: Promise<void> | undefined;
  transport.close = () => transportClosing ??= closeTransport();

  let connected = false;
  let closing: Promise<void> | undefined;
  client.onclose = () => {
    const wasConnected = connected;
    connected = false;
    if (wasConnected && !closing) {
      // Let the SDK settle pending requests even if the disconnect observer throws.
      void Promise.resolve().then(closed).catch(() => {});
    }
  };
  client.onerror = error => {
    if (!http || closing || !connected) return;
    // SDK 1.32.3 reports the end of a resumable SSE stream via onerror instead of onclose.
    const streamEnded = error.message === 'Maximum reconnection attempts (0) exceeded.';
    const sessionExpired = error instanceof StreamableHTTPError && error.code === 404 && http.sessionId !== undefined;
    if (streamEnded || sessionExpired) void transport.close().catch(() => {});
  };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    if (connected && !closing && client.getServerCapabilities()?.tools?.listChanged) changed();
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // SDK connect() doesn't apply its initialize timeout to notifications/initialized.
    await Promise.race([
      client.connect(transport, { timeout }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new McpError(ErrorCode.RequestTimeout, 'Connection timed out')), timeout);
      }),
    ]);
    // A child may have exited while the SDK was sending notifications/initialized.
    if (!client.transport) throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed');
    connected = true;
  } catch (error) {
    await transport.close().catch(() => {});
    throw operationError(error, 'Could not connect to MCP server.');
  } finally {
    clearTimeout(timer);
  }

  function requireConnection(): void {
    if (!connected || closing) throw new Error('MCP connection closed.');
  }

  return {
    async list() {
      requireConnection();
      if (!client.getServerCapabilities()?.tools) return [];
      const discovered: Discovered[] = [];
      const cursors = new Set<string>();
      const deadline = performance.now() + timeout;
      let cursor: string | undefined;
      try {
        do {
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw new McpError(ErrorCode.RequestTimeout, 'Discovery timed out');
          // Use the SDK's protocol schema without compiling remote output schemas or
          // overwriting tool metadata on each page (as Client.listTools() does).
          const page = await client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { timeout: remaining });
          for (const { name, description, inputSchema } of page.tools) {
            discovered.push(description === undefined ? { name, inputSchema } : { name, description, inputSchema });
          }
          cursor = page.nextCursor;
          if (cursor !== undefined) {
            if (cursors.has(cursor)) throw new Error('Repeated pagination cursor');
            cursors.add(cursor);
          }
        } while (cursor !== undefined);
        return discovered;
      } catch (error) {
        throw operationError(error, 'Could not list MCP tools.');
      }
    },
    async call(name, args, signal, timeoutMs) {
      requireConnection();
      if (!validTimeout(timeoutMs)) throw new Error('Invalid MCP request timeout.');
      if (signal.aborted) throw new Error('MCP request was cancelled.');
      const cancellation = new AbortController();
      // The SDK sends the abort reason to the server. Never forward a caller's reason.
      const abort = () => cancellation.abort('MCP request was cancelled.');
      signal.addEventListener('abort', abort, { once: true });
      callTimeout = timeoutMs;
      try {
        return await client.callTool({ name, arguments: args }, CallToolResultSchema, {
          signal: cancellation.signal,
          timeout: timeoutMs,
        });
      } catch (error) {
        if (cancellation.signal.aborted) throw new Error('MCP request was cancelled.');
        throw operationError(error, 'MCP tool call failed.');
      } finally {
        callTimeout = timeout;
        signal.removeEventListener('abort', abort);
      }
    },
    close() {
      return closing ??= Promise.resolve().then(async () => {
        if (connected && http) await http.terminateSession().catch(() => {});
        await transport.close().catch(() => {});
      });
    },
  };
}
