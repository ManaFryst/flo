# Search providers

After workspace or MCP data enters context, each search, fetch and MCP invocation requires fresh approval even if set to Allow. Paired devices cannot authorize external disclosure of private context. A Markdown image shows its URL before a click loads it directly in the browser.

Skill entries marked as containing private context are omitted from catalogs
sent to off-loopback inference. Any successful skill load marks local data;
listing private metadata does too, so both activate disclosure checks. Sending
a skill load to an off-loopback provider requires fresh one-shot approval for
that load, granted by a local user. Sent answers and quotes can remain in
browser history and be sent again later; see [Skills](SKILLS.md). Host MCP
processes have independent OS access and must be trusted separately from Flo's
built-in filesystem and command sandbox policies.

Flo's `web_search` tool accepts `query` and an optional integer `limit` (1–5,
default 5). Requests with unsupported domain or freshness filters fail before
dispatch. It sends a single public query, never a thread or conversation
history. Flo rejects obvious private data, including credential strings, email
addresses, private paths and internal hosts. The filter is heuristic; only
approve queries intended for public disclosure.

The result includes the provider that answered and up to five distinct public
HTTP(S) sources with a URL and, where present, a title, short description and
publication date. Source text is untrusted. Flo does not follow links while
searching.

## Exa MCP

Flo connects anonymously to the [official hosted Exa MCP
server](https://github.com/exa-labs/exa-mcp-server) at
`https://mcp.exa.ai/mcp?tools=web_search_exa` with the project's existing MCP
SDK. It discovers the tool schema at runtime and calls only `web_search_exa`.
The TinyFish key is never sent to Exa.

Live anonymous verification returned only `web_search_exa`. Its schema declared
draft-07, `additionalProperties: false`, and these properties:

| Property | Type | Constraints |
| --- | --- | --- |
| `query` | string | Required, minimum length 1 |
| `numResults` | number | Optional; description says the default is 10 |
| `objective` | string | Required, minimum length 1, maximum length 4096 |

The live schema included `objective` even though the published source described
only `query` and `numResults`. When the discovered schema requires it, Flo sends
a fixed instruction that favors relevant official public sources. The observed
response was a text block with `Title`, `URL`, `Published`, `Author` and
`Highlights` fields in each record, separated by blank lines and `---`.

An anonymous two-result query about the Node.js test runner returned:

- <https://nodejs.org/api/test.html>
- <https://nodejs.org/learn/test-runner/using-test-runner>

## TinyFish TinySearch

Flo uses the [official TinySearch
contract](https://docs.tinyfish.ai/tinysearch/api/search.md):
`GET https://api.search.tinyfish.ai/?query=…` with an `X-API-Key` header. It uses
`results[].url`, `title`, `snippet` and optional `date`. Flo reads the first page
and doesn't request page content or send a purpose. Ordinary searches require
a successful connection test for the saved key, including when TinyFish is the
fallback. The explicit connection test sends one fixed public query and verifies
that a usable source comes back. No TinyFish key or live call was used for
implementation verification; the requests and errors are covered by fixtures.

## Fallback and errors

Flo tries the configured alternate provider at most once after a rate limit,
timeout or temporary transport/service failure. It doesn't fall back after
cancellation, a rejected query, authentication or credits errors, unsupported
responses, or a valid response with no results. When the fallback answers, the
result identifies the answering provider and explains why it was used.

Exa's MCP `ai.exa/rateLimited` metadata and HTTP 429 map to the same safe error.
Flo does not return raw provider errors or caller cancellation reasons. Provider
requests respect HTTP Retry-After on 429 and 503 in the running service, have
an eight-second deadline per attempt and responses are capped at
512 KiB before parsing.
