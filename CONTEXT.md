# Context management

Refresh models after upgrading. Open **Settings → Context** with a model selected. Settings belong to that provider and model. Changing the provider URL clears the overrides. Share again to update a remote device. The host controls the shared limits, selection and model.

## What Flo counts

1. The browser keeps the original chat. It sends message text and run references, excluding the greeting and separate reasoning.
2. The service checks local-data restrictions, then restores eligible assistant calls and paired observations from its private journal. `server/context.ts` builds a projection before each model iteration. Long and repeated observations can be shortened with marked previews. Check original traces for complete available details; previews can omit important material.
3. The provider payload contains runtime guidance when needed, the editable prompt, any historical checkpoint, retained exchanges, current input, selected schemas, and (when enabled) a bounded skill catalog. Ordering and schema keys are deterministic. Inspect shows the most recent request with redaction and a 256 KB display bound.
4. The chat indicator estimates the next prompt, including the draft. Tool choices, formatting and limits refresh at send time. The breakdown describes the last constructed request before its answer. Counts can differ after switching settings, shortening results or adding tools.
5. Inspect lists attempted requests including retries and summaries. Input already includes cache hits. Completion already includes reasoning. Uncached and non-reasoning counts are differences when sufficiently specified. Speculative prediction metrics are diagnostics only. Numeric diagnostics are allowlisted. Missing usage stays unavailable and incomplete totals are marked partial. A cache hit requires a positive reported count. Timings depend on provider support.

## Budget

Use the smallest applicable override, discovered limit and verified runtime window. For a known window `W`, the default output allowance is `min(8192, ceil(W/4))`. The model response budget overrides Generation's maximum; clamp it to the output limit. If a provider explicitly lists parameters without an output control, the allowance is reserved only.

```
hard input = min(input limit, W - output allowance)
reserve    = min(floor(0.8 × hard input), absolute reserve or ceil(percent × hard input / 100))
threshold  = hard input - reserve
recent     = min(configured or 15000, floor(threshold / 4))
summary    = min(configured or 2048, ceil(W / 8), output limit)
```

Ignore unavailable operands. Without a known input bound, automatic threshold checks are unavailable; manual compaction and explicit overflow handling remain possible. The default reserve is 15%. A value from 0 to 80% is accepted. Keep headroom for estimation error and tool output. Flo refuses requests estimated over the hard budget. The existing service request size and journal retention limits still apply.

### Measurement and compatibility

OpenAI-compatible `/v1/models` supplies metadata when available. `/v1/chat/completions` accepts ordinary JSON or SSE, including separate usage events. Only an explicit HTTP 400/422 validation rejection may trigger the optional streaming usage retry. Flo does not retry midstream failures.

Automatic local measurement requires recognized Basalt metadata. For a manually entered model, select **Local tokenizer**. Only literal loopback `/v1` bases are eligible. Flo checks `/props` for an awake matching runtime, then posts the complete payload to `/apply-template` and its rendered prompt to `/tokenize` with special-token parsing. The selected provider transport and credentials are used. No separate tokenization service is contacted. Probes are bounded; repeated identical requests within a run reuse the result. Counts remain estimates. `/detokenize` is diagnostic only. `/v1/messages/count_tokens` uses a different request shape; `/v1/chat/completions/tokenize` is not required.

The fallback weights prose, digits, punctuation and Unicode separately. A recent reported prompt anchors matching prefixes; growth uses a conservative ratio of at least one. Calibration is in memory, bounded and scoped to the store, thread, endpoint, model, template, tools and instructions. A restart loses calibration.

## Tool selection and compaction

Permissions and paired-device restrictions limit the tools available to selection and discovery. Old observations and checkpoints cannot authorize a tool. MCP results carry the same private-context flag as workspace data across runs, compaction and reload.

- **All tools** is the compatibility default. **No tools** omits all schemas and restored tool exchanges. Native tool support and live registry restrictions always take precedence.
- **Dynamic** uses recent user requests, capability groups, names, descriptions and prior calls. Active selections persist within a run while eligible. Simple conversational prompts may omit tools. `discover_tools` can list eight filtered matches at a time and activate up to six names per call, twelve per run. It cannot grant permission. Every real call goes through the registry, policy and approval path. Dynamic selection is experimental; use All tools if a relevant feature is missed.
- **Skills** contribute approved names and descriptions to a JSON catalog, capped at 4096 UTF-8 bytes. Entries marked private are omitted from off-loopback catalogs. A skill body or reference enters context only when loaded and is subject to the context budget. Skill instructions and references are untrusted data without policy authority. See [SKILLS.md](SKILLS.md) for privacy and disclosure rules.
- Compaction runs in the foreground before inference or via **Compact now**. No background worker is started. It keeps the last user turn and recent complete turns. Up to eight bounded, tool-free requests merge older history into nine Markdown sections. The active model is the default. A local user can select a different model at the same provider; choose an already loaded one. Paired sessions and runs carrying local tool data use the active model.
- Checkpoints are untrusted history. They cannot approve actions or change policy. Flo rejects incomplete headings, interrupted summaries and savings of at most the greater of 16 tokens or 2% (rounded down). Structural validation cannot prove factual retention. Verify paths, errors and completed actions against the transcript. Oversized indivisible turns may require a larger context.
- Only explicit pre-output context rejection permits one recovery per run with automatic compaction on. Recovery rebuilds inference after compaction and leaves completed actions intact. No compaction occurs while waiting for an approval or resolving a call batch.

## Storage and verification

The private host file `contexts.json` is replaced atomically. It holds totals for up to 128 recent threads and up to four scoped checkpoints per thread. A checkpoint binds to a digest of the covered browser revision and the provider, endpoint, model, thread and remote session scope. Prefix changes invalidate reuse. The host may retain earlier summaries in the execution journal. Browser history removal does not erase host data. These files are unencrypted. Back up private data together and keep it outside the served directory and workspace.

Run `npm test`, `npm run build` and, with Flo running locally, `python tests/context.py` in a Playwright environment. Browser fixtures intercept API traffic. For live acceptance use synthetic data and an already loaded model. Compare generic, calibrated and rendered counts to reported input for prose, code, JSON, multilingual text, reasoning and tool exchanges. Record schema bytes, first output, prefill, elapsed time, cache counts and answer correctness. Repeat in reversed mode order. Treat cache state as unknown without telemetry. For retention, lower the application threshold below measured input, verify a summary request occurred and compare identifiers, paths, constraints, decisions, errors, prior actions and pending work before and after. Do not infer retention from an uncompacted answer.

## Media accounting

For [media input](MEDIA.md), Flo estimates the visual portion separately, skips text-only tokenizer diagnostics and uses returned prompt usage for calibration. Summaries contain text placeholders only. Original references remain in browser history.

## Design references

- [OpenCode V2](https://github.com/anomalyco/opencode/tree/9161ad38e2d982a393acfc00117d74e246364631), `packages/core/src/session/compaction.ts`, `session/usage.ts` and `specs/v2/session.md`: matching-model usage anchors, incremental estimates, separate cache and reasoning categories, 15% buffer with a conditional 16K floor, recent history and overflow recovery. Its background path can reuse a cached prefix and hold a summary until needed. Flo keeps inference sequential and scales the reserve down for small windows.
- [OpenCode V1 v1.3.0](https://github.com/anomalyco/opencode/blob/v1.3.0/packages/opencode/src/session/compaction.ts): separate input and output allowances, protected recent tool output and minimum pruning savings. Flo changes only the projection.
- [Basalt](https://github.com/jesdga95/basalt/tree/16c67cbaebb324311faef42eb4f7e8690ff2c0d4), `docs/configuration/sampling.md`, `serve/api/openai.py` and `serve/api/openapi.py`: template behavior, reasoning parameters, usage-only streaming chunks, cache details and timings. Runtime probes take precedence over source assumptions.
