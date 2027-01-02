# Developing Flo

The owner decides scope, design and acceptance. Claude reviews architecture. Astra implements and verifies the approved brief. Read [AGENTS.md](AGENTS.md) for the operating agreement, privacy review and publication checks.

## v0.5.0 · Skills

Skills use Linux `/proc/self/fd` descriptor-relative storage checks. Keep the
documented slug, frontmatter, reference-path, entry and byte limits in
[SKILLS.md](SKILLS.md). Manually installed skills default to private. Every
successful load marks local data; listing private metadata does too. Paired
devices load skills only with loopback inference. A draft is a full replacement
per name; keep an approved installed version active until approval, and reject
stale drafts. Rejecting a manually installed pending skill disables it.
Settings review binds approval to the current content and state. Skill text and
commands are never executed by the skill system. Preserve these boundaries,
prevent skill results from replaying through tool history, and remember host
MCP processes have independent OS access outside built-in filesystem and
sandbox policies. See [SKILLS.md](SKILLS.md).

## v0.4.3 · Command startup and media input

`startSandbox` in `server/sandbox.ts` compiles `server/quota.c` once at service startup, in fresh protected state. The probe and all commands share a runner bound to that build. Build and probe failures leave execution unavailable. Test source edits with a disposable checkout, including a broken build on restart. Keep the backing directories outside the workload, charge before mutation and require clean teardown and completion evidence before sync. Exercise caught quota errors, children, overwrites, sparse files, restart and cancellation.

Read [media input](MEDIA.md) before editing attachments. `server/mediaPolicy.ts` resolves capabilities from host policy and validates private references. `src/provider.ts` constructs content parts only for inference. Test forged model flags, text-only history, summary isolation, authenticated reads and browser reloads. Verify real image and video answers with known synthetic content, without recording requests or credentials.

## Tool access

Every conversation uses one agent. `mode` controls provider tool support and `context.mode` selects All, Dynamic or No tools. Check paired-device eligibility before discovery, preparation and dispatch. Dispatch also checks the offer, registry identity and current permission. Saved threads, grants and device settings from v0.4.1 and v0.4.2 must remain usable.

The existing built-in session carries disclosure state. Filesystem, command and MCP data can make context private. Exercise subsequent web and MCP approvals, journal reload, compaction and provider changes whenever altering this path. See [context](CONTEXT.md), [filesystem](FILESYSTEM.md), [sandbox](SANDBOX.md), [search](SEARCH.md) and [remote access](REMOTE.md).

## Verification

`python tests/attachments.py` exercises actual upload and preview routes with a synthetic image and intercepted inference. Use a disposable service with isolated home and state. Set `FLO_TEST_ORIGIN` if it runs on a separate loopback port.

Use `npm test` and `npm run build`. Review any skipped sandbox cases. With an isolated local test server and Playwright Chromium, run `python tests/context.py`, `python tests/composer.py` and `python tests/preview.py`. Keep screenshots outside the repository. Use a synthetic home and separate private state for live acceptance. Check read-only and writable snapshot outcomes independently of model replies.

### Skills browser acceptance

`tests/skills.py` is a browser acceptance test, not a unit test. It requires
Playwright Python and Chromium, an already-running server at
`http://127.0.0.1:5173/`, a disposable OS account whose actual home directory
as reported by Node's `os.userInfo()` is synthetic, and a `FLO_DATA_DIR`
outside the checkout shared by the server and test. Setting `HOME` alone may
not change the `os.userInfo()` result. The test also requires
`FLO_TEST_DISPOSABLE=1` and `FLO_TEST_SCREENSHOTS` outside the checkout. It
creates synthetic skills, exercises the UI at desktop and mobile sizes, and
cleans fixtures through the UI. Do not point it at personal skill data. Example:

```sh
FLO_DATA_DIR=/path/to/disposable-data \
npm run dev
```

In a second terminal:

```sh
FLO_TEST_DISPOSABLE=1 \
FLO_DATA_DIR=/path/to/disposable-data \
FLO_TEST_SCREENSHOTS=/path/to/disposable-screenshots \
python tests/skills.py
```

## Deferred work

Commit `8c9f581` holds the original conversation mode implementation for reference when designing a dedicated coding subagent.

Keep remote commands disabled pending independent review of the full sandbox, including quota enforcement.
