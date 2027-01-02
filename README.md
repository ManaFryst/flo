# Flo v0.5.0 · Skills

Flo is a single-user, local-first personal agent harness. A loopback Node service hosts the React interface, calls OpenAI-compatible providers and manages MCP tools. The endpoints you select can receive conversation content, tool definitions, arguments and results. Use trusted providers and servers.

**Remote access is off by default.** To use a trusted device on your tailnet, build the app and open **Settings → Remote** on the host. Review [setup, device approvals, certificate disclosure and limitations](REMOTE.md) before enabling. Share only the models you want to use. Inference still runs through the host. Conversations stay in each browser. Remote commands and MCP are unavailable.

**Settings → Context** controls token budgets, measurement, tool selection and foreground compaction for the selected model. Click the context count in chat to inspect requests and usage or choose **Compact now**. See [context management](CONTEXT.md) for limits, data retention and compatibility.

**Skills** are approved guidance files managed locally in **Settings → Skills**. Skills require Linux `/proc` storage support; if unavailable, Skills are disabled while ordinary chat remains available. The model sees a bounded catalog of approved names and descriptions and can load a skill when relevant. Skill text is untrusted guidance: it grants no permissions and cannot change tool policy. See [skill format, review and privacy boundaries](SKILLS.md).

**Media input:** refresh models in provider settings, then attach images or a short video in any conversation. See [formats, private storage and sharing](MEDIA.md).

## Upgrading to v0.5.0

Every conversation uses the same agent. Existing threads, tool permissions, provider shares and paired sessions carry over. **Review Capabilities and paired devices before continuing older chats.** All conversations can use enabled tools under the current permissions, approvals and folder scopes. This includes workspace changes from paired devices. Disable tools or restrict scopes on the host to limit access.

Restart Flo and reload open tabs after upgrading. At startup Flo builds the [command quota helper](SANDBOX.md) in private storage. Offline commands require unprivileged FUSE, a C compiler and libfuse3 development files. A failed build or self-test disables commands until restart.

The Skills feature and its drafting/loading tools are available after upgrade; no skill content ships with Flo, so **Settings → Skills** starts empty. To add one, ask Flo to draft it, then open **Settings → Skills**, refresh, review and acknowledge every file, and approve. Approval is bound automatically to the reviewed content. The Run inspector lists skill metadata included in context and skill files loaded for that run. Existing browser conversations and answers remain in place. See [skill storage, limits and privacy](SKILLS.md).

## Architecture

The React interface sends requests to the local Node service and consumes newline-delimited JSON events. The service owns the active run, checks approvals and journals tool execution. Vite supplies the development interface; the same service hosts the compiled production interface.

| Component | Responsibility |
| --- | --- |
| `src/useChat.ts`, `src/Execution.tsx` | Conversation state, approvals, traces and inspector |
| `server/service.ts`, `server/agent.ts` | Request boundaries, context, cancellation and execution limits |
| `server/context.ts`, `server/measurement.ts`, `server/selection.ts` | Prompt projection, accounting, checkpoints and tool selection |
| `server/skills.ts`, `src/Skills.tsx` | Local skill catalog, approval and read-only loading |
| `server/remote.ts`, `server/remoteAccess.ts`, `server/tailnet.ts` | Private Serve gateway, device pairing, shared models and live identity checks |
| `src/provider.ts` | OpenAI-compatible discovery, streaming and native function calls |
| `server/registry.ts`, `server/capabilities.ts` | Tool identities, schema validation, permissions and server configuration |
| `server/mcp.ts`, `server/network.ts` | MCP transports and destination validation |
| `server/persistence.ts`, `server/redact.ts` | Private storage, restart recovery and bounded results |
| `server/builtins.ts`, `server/filesystem.ts`, `server/fs-linux.py` | Native tool policy, scope management and descriptor-relative file access |
| `server/commands.ts`, `server/sandbox*.ts` | Run-local jobs, staged writeback, Linux launcher and resource checks |
| `server/search.ts`, `server/webfetch.ts`, `src/citations.ts` | Search providers, static page retrieval and source links |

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
3. Set **Native tools** per model. **Auto** respects `supported_parameters` when provided and tries standard `tools` when capabilities are unknown and tools are available. **Enabled** forces the attempt; **Disabled** uses ordinary chat. Discovery alone cannot confirm support. A compatible model must return native `tool_calls` with IDs, complete JSON arguments and `finish_reason: "tool_calls"` on `/chat/completions`. Streaming requests ask for usage. Explicit validation rejection of `stream_options` allows one retry without it. Flo never interprets ordinary assistant text as commands or silently switches models.
4. **Generation** saves automatically. Leave optional values blank for provider defaults. **System Prompt** has its own enable switch and Save action. Tool runs prepend brief runtime instructions; function schemas travel separately.
5. Enter sends, Shift+Enter inserts a newline. Close or Escape hides chat while work continues. **Stop** cancels the run, including pending approvals. Closing the browser connection interrupts work. External actions may already have taken effect. Check their outcome before retrying, regenerating, continuing, or editing and resending a turn.

**New chat** retains threads under History. Editing replaces later turns. Changing providers sends retained conversation text to the selected destination on the next turn. Reasoning and the greeting are excluded. Native tool exchanges are restored only for a matching thread, provider ID, endpoint and model while tools are available and the journal retains them. Automatic compaction can replace older turns in the model request. The full chat remains in browser history. The host also stores private summaries and usage totals in `contexts.json`.

## Workspace and built-in tools

On Linux, Flo creates `~/.flo/workspace/` under the OS account's home, with private directories (0700). It leaves existing content in place. Use distribution Python 3.10+ at `/usr/bin/python3` and ripgrep at `/usr/bin/rg`. Filesystem startup checks fail closed if the location or helper is unsuitable. `FLO_DATA_DIR` changes private application storage only.

**Capabilities → Built-in tools** controls each group and tool. Filesystem and execution default to Allow inside the workspace with loopback inference. This includes file deletion. Use a dedicated workspace with backups. Data from web pages, tool results and project files can contain misleading instructions. A permitted command can do anything allowed by its snapshot, independent of individual editor tool settings. Use scope restrictions or disable execution for narrower access.

Configured host MCP servers run as independent processes and may have OS access beyond Flo's built-in filesystem scopes and command sandbox. Trust their code and configuration; do not give them access to Flo's private application data or skills. Skill text and commands are never executed by the skill system.

**Filesystem scopes** accepts existing paths. Full, Read only, Ask and Deny combine restrictively. A disabled rule is ignored, so use Deny to exclude a child from an allowed parent. Changes cancel active runs and outstanding approvals. Operations outside configured paths are denied. Scope and tool settings are never writable through a native tool.

- Sensitive metadata such as `file_info` on an authorized `.ssh` directory or `.env` file requires fresh approval and loopback inference. Reading those contents is unavailable, including via commands. Flo blocks key material, cloud configuration, browser profiles, password stores, authentication sockets, Git internals and trusted state. See [filesystem policy and limits](FILESYSTEM.md) and the exact lists in `server/fs-linux.py`.
- `exec_command` runs Bash in a **disposable copy of one project directory**. Use a relative `cwd` and relative paths inside the shell. An exact extra directory scope or expansion from read-only to workspace requires fresh approval. There is no network escalation. `exec_status`, `exec_output` and `exec_cancel` use a handle returned by `waitMs` during that run. One command runs at a time. Ending a run cancels remaining jobs.
- Install the standalone **Codex CLI 0.179.0**, unprivileged Bubblewrap and a systemd user manager with cgroup v2. [Sandbox setup](SANDBOX.md) describes the pinned helper, required binaries, limits and unsupported environments. Flo builds its own mount policy and invokes the upstream seccomp stage. Missing prerequisites disable execution. A successful launch can still return a nonzero shell exit status. Ordinary exits, including nonzero codes, synchronize validated changes. A timeout or cancellation before sync discards the snapshot. A conflict or interruption during sync can leave partial changes. The trace keeps up to 24,000 characters per output stream.

## Web search and sources

Search and fetch default to Ask. In **Settings → Web search**, choose anonymous Exa or TinyFish. Save and test a TinyFish key before using it. Tests send a public query and may incur charges. The default fallback tries TinyFish only when configured and tested. Choose None to disable fallback. [Provider contracts](SEARCH.md) explains rate limits, errors and restrictions. Neither current adapter applies freshness or domain filters.

`web_fetch` reads public HTTP(S) pages through DNS-pinned connections with per-hop checks, at most five redirects, a 12-second timeout, a 512 KiB decoded body limit and 24,000 characters of extracted text. Static HTML and plain text are supported. Scripts do not run. Flo sends no browser cookies or provider authentication. Links open in your normal browser when clicked and are outside this transport.

Search and fetch assign numbers to URLs within each run. Expand **Sources** to review them. A linked `[1]` identifies a recorded URL; it does not establish that the claim is correct. Unknown IDs remain text.

**Disclosure:** Tools can return local data to the selected inference provider. Non-loopback inference requires approval for local workspace operations. After a local operation or MCP result, each outbound search, fetch and MCP call requires separate approval for its arguments. History carries a local-data flag; switching remote endpoints or replaying expired local-data history can require a new chat. These checks are conservative and do not trace arbitrary transformations. Keep secrets out of prompts and workspace files. Inspect the requested destinations and arguments. No approval permits sending protected file contents.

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

New MCP tools default to **Ask**. **Allow once** applies to one invocation. **Always allow**, when available, persists for that tool, including future arguments. **Deny** in chat rejects one request; Deny in Capabilities removes the tool from future requests. Material MCP definition or configuration changes reset grants. Server annotations do not grant permission. Tools can have real side effects; start with read-only tools and narrow credentials.

One run at a time executes calls sequentially. **Capabilities** exposes defaults of 12 model iterations, 24 calls, 60 seconds per tool, 600 seconds active time, 16 KiB per result and three consecutive identical calls. Approval waits pause active time and expire after ten minutes. A separate 1 MB run output safeguard and 4 MB request/history checks bound large inputs. **Continue** starts a fresh bounded run after a limit. Ambiguous execution failures stop the run without automatic retries.

Expand trace arguments and results for plain-text inspection and copying. Text and structured results are supported; other blocks retain type markers. Oversized results become explicit JSON preview envelopes. **Inspect** shows the latest request, system instructions, model, execution counts and provider-reported usage when supplied. Debug payloads over 256 KB are abbreviated. Redaction covers known credentials, common secret field names and direct schema secret annotations. Avoid pasting secrets into messages, schemas or tool data; arbitrary transformed or unlabeled secrets cannot be reliably recognized.

## Storage and isolation

- Browser `localStorage` holds settings, threads, assistant output, reasoning and traces. Provider keys are URL-bound in tab `sessionStorage` and sent to the local service for individual requests. Explicitly sharing a provider saves a separate host copy of its key. Browser quotas apply; tabs do not synchronize edits.
- `~/.local/share/flo` holds private JSON files for server settings, MCP credentials, grants, limits and the execution journal. Unix directory mode `0700`, files `0600`; **no encryption at rest**. The journal retains up to 40 recent runs with an approximately 8 MB budget. Interrupted runs are marked on restart and never replayed. Clearing browser data does not erase these files.
- Stop the older service before upgrading. On first default startup Flo copies and verifies `~/.local/share/yaz` into a private staging directory, then publishes the snapshot under `~/.local/share/flo`. The original remains intact. A completion marker prevents repeat imports. If both directories already exist without that marker, startup stops. Back up both and choose the intended directory explicitly. `FLO_DATA_DIR` takes priority over the legacy `YAZ_DATA_DIR`; either bypasses migration. To recover the original snapshot, stop Flo and point the override at a private copy of the original directory outside the project. Keep the same browser origin and profile for existing chats and settings.
- Only use a trusted local profile and OS account. Administrative API requests require the loopback host, browser same-origin metadata and a custom header. These checks protect against cross-origin web requests; they do not authenticate local processes. Configured tools and servers must be trusted to handle their own inputs, schemas and credentials safely.
- Chat supports GFM, math, highlighting, reasoning and isolated previews. Ordinary HTML is disabled. **View** explicitly opens selected code in nested opaque sandbox frames with restricted networking. Remote Markdown images require a click. Browser isolation provides no CPU quota.

## Verification

The workspace workflow was exercised with an already-running local model, a disposable Python project, failing tests, a targeted edit and a passing rerun. Anonymous Exa and public page retrieval were exercised live. TinyFish and external MCP workflows have deterministic fixtures; live TinyFish acceptance requires a separately supplied key.

Run `node --test tests/{builtins,filesystem,sandbox,search,webfetch,citations}.test.mjs` for focused checks. Review skips on hosts without the Linux sandbox. Optional `python tests/preview.py` requires Playwright Python, Chromium and a running Flo service on port 5173.

`npm test` runs Node tests with disposable local MCP and inference fixtures. `npm run build` checks `src/` and `server/` before bundling. Large on-demand Markdown and Mermaid chunks can produce build warnings.

For isolated desktop and mobile Skills acceptance using `tests/skills.py`, see
the [Skills browser acceptance procedure](development.md#skills-browser-acceptance).
