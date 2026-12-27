# Flo v0.2.1

Flo is a single-user, local-first personal agent harness. A loopback Node service hosts the React interface, calls OpenAI-compatible providers and manages MCP tools. The endpoints you select can receive conversation content, tool definitions, arguments and results. Use trusted providers and servers.

## Architecture

The React interface sends requests to the local Node service and consumes newline-delimited JSON events. The service owns the active run, checks approvals and journals tool execution. Vite supplies the development interface; the same service hosts the compiled production interface.

| Component | Responsibility |
| --- | --- |
| `src/useChat.ts`, `src/Execution.tsx` | Conversation state, approvals, traces and inspector |
| `server/service.ts`, `server/agent.ts` | Request boundaries, context, cancellation and execution limits |
| `src/provider.ts` | OpenAI-compatible discovery, streaming and native function calls |
| `server/registry.ts`, `server/capabilities.ts` | Tool identities, schema validation, permissions and server configuration |
| `server/mcp.ts`, `server/network.ts` | MCP transports and destination validation |
| `server/persistence.ts`, `server/redact.ts` | Private storage, restart recovery and bounded results |

## Installation

Use Node.js 24+ and npm from the project root:

```sh
git clone https://github.com/ManaFryst/flo.git
cd flo
npm ci
npm run dev
```

Open **http://127.0.0.1:5173/**. Keep this origin stable for browser history. `/presentation` is interactive in the original frame; `/demo` is a scripted sequence without inference. To run the production build, stop development first:

```sh
npm run build
npm start
```

`npm run preview` uses the same production service. With dependencies installed, `node server/main.ts --dev` and `node server/main.ts` work directly. `PORT` or `--port` selects a different loopback port. Run one instance per data directory. Restart after server code changes. Ctrl+C stops the service and closes MCP connections.

The Node service replaces the development relay. `VITE_LOCAL_LLM_PORT` is unused. Provider CORS changes are unnecessary. Serving `dist/` alone or launching Vite directly omits the runtime. Keep this service local; it trusts processes running on your machine. Do not reverse proxy it, share a host with untrusted users or expose it publicly.

## Providers and chat

1. In **Settings → + Add provider**, enter a name and API base, e.g. `http://127.0.0.1:8080/v1`. Bare origins default to `/v1`. Custom prefixes are retained. Use the API key field for optional Bearer authentication.
2. **Test connection** checks `GET /models`. **Refresh models** populates the picker. You can type a model ID if discovery is unsupported. Save the enabled provider.
3. Set **Native tools** per model. **Auto** respects `supported_parameters` when provided and tries standard `tools` when capabilities are unknown and tools are available. **Enabled** forces the attempt; **Disabled** uses ordinary chat. Discovery alone cannot confirm support. A compatible model must return native `tool_calls` with IDs, complete JSON arguments and `finish_reason: "tool_calls"` on `/chat/completions`. Streaming tool requests ask for usage; providers rejecting `stream_options` may work with Streaming off. Flo never interprets ordinary assistant text as commands or silently switches models.
4. **Generation** saves automatically. Leave optional values blank for provider defaults. **System Prompt** has its own enable switch and Save action. Tool runs prepend brief runtime instructions; function schemas travel separately.
5. Enter sends, Shift+Enter inserts a newline. Close or Escape hides chat while work continues. **Stop** cancels the run, including pending approvals. Closing the browser connection interrupts work. External actions may already have taken effect. Check their outcome before retrying, regenerating, continuing, or editing and resending a turn.

**New chat** retains threads under History. Editing replaces later turns. Changing providers sends retained conversation text to the selected destination on the next turn. Reasoning and the greeting are excluded. Native tool exchanges are restored only for a matching thread, provider ID, endpoint and model while tools are available and the journal retains them. There is no automatic context compaction.

## Capabilities → MCP servers

Choose **+ Add server**, save, then **Connect**. Enabled servers start disconnected after a restart. **Test connection** establishes a live connection and discovers tools. Expand the tool count to enable tools and set Ask, Allow or Deny. Refresh manually if the server does not advertise list-change notifications. Disable or disconnect to withdraw its tools.

Examples using the bundled disposable fixture:

| Field | STDIO | Streamable HTTP |
| --- | --- | --- |
| Name | Calculator | Local demo |
| Transport | Local command (stdio) | HTTP |
| Command | `node` | — |
| Arguments (JSON) | `["tests/fixtures/mcp-mock.mjs","stdio"]` | — |
| Working directory | Project root (default when started here) | — |
| Endpoint URL | — | `http://127.0.0.1:8765/mcp` |

For the HTTP example, start `node tests/fixtures/mcp-mock.mjs http 8765` separately. Both fixtures expose `add` and `echo`. With a compatible provider, try “Use the add tool to add 6 and 36.” Check the actual arguments before approving.

- STDIO runs a local program with your OS privileges. Inspect it first. Launch requires confirmation, uses a structured argument list and the SDK's limited inherited environment plus your environment JSON (e.g. `{"LANG":"C.UTF-8"}`). Flo does not sandbox the executable or install MCP servers. Keep credentials out of command lines.
- HTTP accepts optional Bearer tokens and a JSON object of static headers. Use HTTPS for remote endpoints. HTTP is limited to explicitly configured loopback/private addresses including Tailscale ranges and carries data in cleartext. Requests validate DNS answers, pin connections and reject redirects, embedded credentials, query strings, link-local and known metadata destinations. Keep credentials out of URLs. Editing a connection target clears unentered secrets.
- Official `@modelcontextprotocol/sdk` 1.32.3 proposes `2025-11-25`; its supported list also includes `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`. Streamable HTTP requires a compatible HTTP revision. Legacy SSE transport, interactive OAuth, sampling, roots, elicitation, resources and prompts are outside this release.

## Execution and inspection

New tools default to **Ask**. **Allow once** applies to one invocation. **Always allow** persists for that tool, including future arguments. **Deny** in chat rejects one request; Deny in Capabilities removes the tool from future requests. Material definition or configuration changes reset grants. Server annotations do not grant permission. Tools can have real side effects; start with read-only tools and narrow credentials.

One run at a time executes calls sequentially. **Capabilities** exposes defaults of 12 model iterations, 24 calls, 60 seconds per tool, 600 seconds active time, 16 KiB per result and three consecutive identical calls. Approval waits pause active time and expire after ten minutes. A separate 1 MB run output safeguard and 4 MB request/history checks bound large inputs. **Continue** starts a fresh bounded run after a limit. Ambiguous execution failures stop the run without automatic retries.

Expand trace arguments and results for plain-text inspection and copying. Text and structured results are supported; other blocks retain type markers. Oversized results become explicit JSON preview envelopes. **Inspect** shows the latest request, system instructions, model, execution counts and provider-reported usage when supplied. Debug payloads over 256 KB are abbreviated. Redaction covers known credentials, common secret field names and direct schema secret annotations. Avoid pasting secrets into messages, schemas or tool data; arbitrary transformed or unlabeled secrets cannot be reliably recognized.

## Storage and isolation

- Browser `localStorage` holds settings, threads, assistant output, reasoning and traces. Provider keys are URL-bound in tab `sessionStorage` and sent to the local service for individual requests. Browser quotas apply; tabs do not synchronize edits.
- `~/.local/share/flo` holds private JSON files for server settings, MCP credentials, grants, limits and the execution journal. Unix directory mode `0700`, files `0600`; **no encryption at rest**. The journal retains up to 40 recent runs with an approximately 8 MB budget. Interrupted runs are marked on restart and never replayed. Clearing browser data does not erase these files.
- Stop the older service before upgrading. On first default startup Flo copies and verifies `~/.local/share/yaz` into a private staging directory, then publishes the snapshot under `~/.local/share/flo`. The original remains intact. A completion marker prevents repeat imports. If both directories already exist without that marker, startup stops. Back up both and choose the intended directory explicitly. `FLO_DATA_DIR` takes priority over the legacy `YAZ_DATA_DIR`; either bypasses migration. To recover the original snapshot, stop Flo and point the override at a private copy of the original directory outside the project. Keep the same browser origin and profile for existing chats and settings.
- Only use a trusted local profile and OS account. Requests require the loopback host, browser same-origin metadata and a custom header. These checks protect against cross-origin web requests; they do not authenticate local processes. Configured tools and servers must be trusted to handle their own inputs, schemas and credentials safely.
- Chat supports GFM, math, highlighting, reasoning and isolated previews. Ordinary HTML is disabled. **View** explicitly opens selected code in nested opaque sandbox frames with restricted networking. Remote Markdown images require a click. Browser isolation provides no CPU quota.

## Verification

Flo 0.2.1 was tested with a live OpenAI-compatible model and a disposable STDIO MCP fixture. Both streamed `delta.tool_calls` and JSON `message.tool_calls` worked. The checks covered dependent calls, error recovery, denial and inference cancellation. External MCP infrastructure was not exercised.

`npm test` runs Node tests with disposable local MCP and inference fixtures. `npm run build` checks `src/` and `server/` before bundling. Large on-demand Markdown and Mermaid chunks can produce build warnings.
