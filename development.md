# Developing Flo

The owner decides scope, design and acceptance. Claude reviews architecture. Astra implements and verifies the approved brief. Read [AGENTS.md](AGENTS.md) for the operating agreement, privacy review and publication checks.

## v0.4.1 · Agent Modes

The browser saves `agentMode` on each thread. The service validates it and the agent captures the choice for the run. Missing values default to Agent. `mode` still controls provider tool support, while `context.mode` selects All, Dynamic or No tools. The model cannot change any of these settings.

`server/modes.ts` classifies capabilities. Keep unknown capabilities out of Chat and Plan. Check the source and native group as well as the name. `Context` supplies only eligible tools to selection and discovery. Dispatch checks the offer, run mode, registry identity and current permission. MCP read-only grants are local trust decisions bound to definition hashes. Never infer trust from a server hint.

The existing built-in session carries disclosure state. Filesystem, command and MCP data can make context private. Exercise subsequent web and MCP approvals, journal reload, compaction and provider changes whenever altering this path. See [context](CONTEXT.md), [filesystem](FILESYSTEM.md), [sandbox](SANDBOX.md), [search](SEARCH.md) and [remote access](REMOTE.md).

## Verification

Use `npm test` and `npm run build`. Review any skipped sandbox cases. With an isolated local test server and Playwright Chromium, run `python tests/context.py`, `python tests/composer.py` and `python tests/preview.py`. Keep screenshots outside the repository. Use a synthetic home and separate private state for live acceptance. Verify Chat reads and directs changes to Agent, Plan runs offline without writeback even when requesting workspace access, and Agent makes a requested fixture change. Check filesystem outcomes independently of model replies.

## Deferred work

Writable Agent snapshots still lack a hard aggregate disk quota. Quota enforcement is deferred to v0.4.2. Keep remote commands disabled until enforcement and independent sandbox review are complete.
