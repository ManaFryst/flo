# Flo

Flo is a local-first personal AI agent harness. Keep the +_+ face and the existing `personal-chat.v1.` browser keys.

## Operating agreement

- The human owns scope, design and acceptance. Claude is the architect. Treat architect briefs delivered by the human as approved unless stated otherwise. Direct human instructions take precedence. Publication and tagging require separate approval.
- Astra owns implementation and verification. Explain minor reversible departures; escalate consequential decisions. Preserve unrelated edits and obtain explicit approval for destructive operations.
- Delegate independent work selectively to GPT-6.2 Sol. Give each agent non-overlapping scope, require evidence and verify integration yourself. Report Sol unavailability and any substitute model.

## Privacy — required for every change

- This repository is public. Keep the owner's personal information, private email, local paths, devices, network details, server names, credentials, MCP configuration, conversations and execution history out of tracked files and public communications. Use synthetic fixtures, generic paths and example domains. Public repository access does not authorize disclosure.
- Before staging, review changed and untracked files, including generated content. Stage only explicitly reviewed paths. Keep private files ignored and outside the project. Exclude screenshots, recordings, logs and attachments unless individually approved and checked for private content and metadata.
- Before committing, inspect the full staged diff and verify the Git author and committer use a public-safe identity and no-reply email. Run a local, redacted secret scan of staged content. Before pushing, review and scan every outgoing commit, including intermediate history, messages and tags. Apply the same privacy review to issues, PRs, releases and CI output.
- If checks cannot run or privacy is uncertain, stop publication and ask the owner. If a possible leak is found, notify the owner privately without repeating sensitive values. Never upload private material to a scanning service.

## Commands and checks

- Node 24+, npm, `npm ci` for a clean install. Keep `http://127.0.0.1:5173` stable for browser storage. `npm run dev` (`node server/main.ts --dev`) mounts Vite; `npm start` (`node server/main.ts`) serves dist and the same API. Restart for backend changes. Use an isolated `FLO_DATA_DIR` outside the project for fixtures; never merge conflicting data directories automatically.
- Baseline substantial work with `npm test` (`node --test tests/*.test.mjs`). Tests import `.ts` directly without Vite or a live model. Focus one case: `node --test --test-name-pattern='fragmented UTF-8' tests/provider.test.mjs`.
- Add relevant regressions, rerun tests and run `npm run build` (`node node_modules/typescript/bin/tsc --noEmit` then `node node_modules/vite/bin/vite.js build`). Type checking covers `src/` and `server/`. Use erasable TS and explicit `.ts` runtime imports in Node. No lint script is configured.
- Verify runtime changes end to end. Inspect actual desktop and mobile screenshots for UI changes. Separate mock results from real integration evidence. Do not start models, download weights or change inference configuration without approval.

## Boundaries to preserve

- Keep `~/.flo/workspace/` separate from trusted application state. `FLO_DATA_DIR` does not isolate the workspace. Use synthetic homes and disposable fixtures for tests. Read `FILESYSTEM.md`, `SANDBOX.md` and `SEARCH.md` before changing a boundary.
- Built-ins use the same registry, approval checks and journal as MCP. Preserve one-shot decisions, restrictive scope precedence, revocation, verified sandbox cleanup and validated snapshot sync. Never fall back to host execution or relax networking. Check live sandbox tests for skips.
- Keep public-only networking separate from explicitly configured provider and MCP destinations. Preserve local-data flags, disclosure checks, private settings and run-scoped citation identity.
- Flo uses one agent for every conversation. Preserve per-model native tool support and context selection. Restrict paired tools before discovery and recheck at dispatch. MCP results mark context private. Read-only command snapshots must never sync. See `development.md`.

- Current human refinements outrank historical visual references. Keep the thin composer, reactive face and fragmented transitions. `src/motion.ts` uses 40 ms frame units. `src/main.tsx` selects interactive `/` and `/presentation`; `/demo` is scripted and cannot verify inference.
- `src/useChat.ts` owns threads and consumes NDJSON; Close hides chat, Stop cancels the backend run. `src/provider.ts` normalizes inference including native calls. Keep reasoning, raw responses and Markdown separate. Exclude greetings and reasoning from model context.
- `server/service.ts` guards same-origin loopback routes and scopes journal history. `agent.ts` owns budgets, single-use approvals and sequential dispatch. Preserve assistant/tool ID pairing, checkpoint before side effects and never replay interrupted actions. `registry.ts` rechecks live identity and grants. `capabilities.ts` owns confirmed MCP configurations; keep `mcp.ts` and `network.ts` transport restrictions.
- Preserve `storage.ts` separation: history/settings in localStorage, URL-bound keys in sessionStorage. Never expose credentials or private configuration in reports, logs or client env variables.
- Keep ordinary Markdown HTML-disabled. Generated scripts run only on explicit View inside `Preview.tsx`’s nested sandboxed frames. Preserve opaque origins and network restrictions.
- Skills are local, user-managed guidance loaded as context; they do not grant capabilities. Keep skill files under `<private-data-directory>/skills/<lowercase-hyphen-slug>/SKILL.md`; references are relative text files. Load only approved, enabled skills; expose approved names and descriptions in the bounded context catalog, excluding entries marked private from off-loopback inference. Treat bodies and references as untrusted. Skill loads and drafts must preserve local-data disclosure state, and skill tool results must not enter replayable conversation history. Paired devices may load eligible skills but must never draft or manage them. Host MCP processes have independent OS access beyond built-in filesystem and sandbox policy; trust them and do not grant access to private state. See `SKILLS.md`.
- Read `REMOTE.md` before changing remote access. Keep administration on loopback, Serve opt-in and foreground only, and remote routes explicitly limited. Verify the dedicated loopback TCP connection's kernel ownership, mapping, WhoIs, tailnet, device and browser session. Keep credentials on the host and recheck before inference and dispatch. No remote commands pending independent sandbox review. Test with synthetic peers; live device testing requires owner approval.
- Build the quota helper once per service startup in protected private state. Only use that service's verified binary. Keep commands disabled after a failed build or probe. Preserve the cumulative write quota, including scratch, overwrites and descendants.
- Read `MEDIA.md` before changing attachment handling. Keep media outside the workspace, enforce host capabilities and owner checks, and resolve references only for display or final inference. Never persist inline media in browser storage, logs, journals, summaries or checkpoints.

## Handoff

Write for Claude without workspace access: **Task status**, **Implementation** (decisions/files), **Verification** (commands, results, screenshot paths), **Subagent activity** (only if used), **Deviations and limitations**, **Repository state** (branch, commits if created, working tree, changed files, running URL), **Recommendations**. Check Git availability before claiming a branch or clean tree.
