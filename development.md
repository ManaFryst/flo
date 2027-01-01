# Developing Flo

The owner decides scope, design and acceptance. Claude reviews architecture. Astra implements and verifies the approved brief. Read [AGENTS.md](AGENTS.md) for the operating agreement, privacy review and publication checks.

## v0.4.3 · Command startup and media input

`startSandbox` in `server/sandbox.ts` compiles `server/quota.c` once at service startup, in fresh protected state. The probe and all commands share a runner bound to that build. Build and probe failures leave execution unavailable. Test source edits with a disposable checkout, including a broken build on restart. Keep the backing directories outside the workload, charge before mutation and require clean teardown and completion evidence before sync. Exercise caught quota errors, children, overwrites, sparse files, restart and cancellation.

Read [media input](MEDIA.md) before editing attachments. `server/mediaPolicy.ts` resolves capabilities from host policy and validates private references. `src/provider.ts` constructs content parts only for inference. Test forged model flags, text-only history, summary isolation, authenticated reads and browser reloads. Verify real image and video answers with known synthetic content, without recording requests or credentials.

## Tool access

Every conversation uses one agent. `mode` controls provider tool support and `context.mode` selects All, Dynamic or No tools. Check paired-device eligibility before discovery, preparation and dispatch. Dispatch also checks the offer, registry identity and current permission. Saved threads, grants and device settings from v0.4.1 and v0.4.2 must remain usable.

The existing built-in session carries disclosure state. Filesystem, command and MCP data can make context private. Exercise subsequent web and MCP approvals, journal reload, compaction and provider changes whenever altering this path. See [context](CONTEXT.md), [filesystem](FILESYSTEM.md), [sandbox](SANDBOX.md), [search](SEARCH.md) and [remote access](REMOTE.md).

## Verification

`python tests/attachments.py` exercises actual upload and preview routes with a synthetic image and intercepted inference. Use a disposable service with isolated home and state. Set `FLO_TEST_ORIGIN` if it runs on a separate loopback port.

Use `npm test` and `npm run build`. Review any skipped sandbox cases. With an isolated local test server and Playwright Chromium, run `python tests/context.py`, `python tests/composer.py` and `python tests/preview.py`. Keep screenshots outside the repository. Use a synthetic home and separate private state for live acceptance. Check read-only and writable snapshot outcomes independently of model replies.

## Deferred work

Commit `8c9f581` holds the original conversation mode implementation for reference when designing a dedicated coding subagent.

Keep remote commands disabled pending independent review of the full sandbox, including quota enforcement.
