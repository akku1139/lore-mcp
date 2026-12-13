# lore-kernel-mcp (Cloudflare Workers)

A stateless MCP server for the Public Inbox HTTP interfaces exposed by `lore.kernel.org`.
It deliberately does not mirror or index the archive. All search and message data are fetched live.

## Tools

- `lore_search`: Public Inbox Atom search. Free-form `query` plus structured filters `from`, `to`, `cc`, `subject`, `after`, `before` (mapped to `f:`, `t:`, `c:`, `s:`, `d:`). Pages with `limit` (1-20, lore's own Atom page size) / `offset` (0-10000); returns `has_more` and `next_offset`, plus `total`, which is the feed's OpenSearch total (lore's search Atom carries none, so it is null in practice — `count` is the number to use; a feed that does declare one is reported as-is). Identity is shared with the thread reader (one Message-ID is one entry): when lore lists both the relay's copy and the author's, they are merged into the author's and `duplicates_removed` says how many copies were merged; an entry that only exists as a relay posting carries `relay: true`. A call returns up to `limit` distinct messages, reading past the page when duplicates would otherwise leave it short (bounded: a few upstream requests per call), and `next_offset` points at the first message the next call should read — so a copy next to the one kept is not handed back. A copy that lore orders far from its twin, beyond what one call scans, can still appear on a later page. `group_by_subject` adds `groups`: hits bucketed by normalized subject.
- `lore_get_patch_series`: given a patch or cover letter, returns the series in order (cover letter, patches with trailers, missing numbers, base-commit, prerequisites, changelog and diffstat from the cover letter, other versions in the thread). Every value carries the Message-ID it came from.
- `lore_get_patch_status`: estimates each patch's state (posted, under_review, changes_requested, queued, applied, possibly_applied, rejected, withdrawn, superseded, unknown) from thread evidence. Each state lists the supporting messages and how they were attributed (`direct_reply`, `subject_match`, `named_patch` when the message names the patch number and belongs to the series the numbers are out of, `series_reply`). Series-wide replies never prove one patch; they give `possibly_applied`.
- `lore_get_thread_summary`: first and last posts, participants, a timeline with a kind per message, decisions (applied / rejected / changes requested) and open questions, each with its Message-ID. Lists are capped and say so.
- `lore_get_message`: fetches `/all/<Message-ID>/raw`, parses RFC 5322/MIME, and returns headers, decoded subject/addresses, body, and attachment metadata. Raw message text is included, capped at 100,000 characters (`raw_truncated` marks the clip). A message the MIME parser rejects is returned the way the thread reader returns it — recovered headers plus `parse_error` — rather than as an internal error. lore answers `/raw` with a one-message mbox, so the `From mboxrd@z ...` envelope line is removed and the body's `>From ` quoting is reversed; `raw` is a plain RFC 5322 message that re-parses to the same fields.
- `lore_get_thread`: fetches `/all/<Message-ID>/t.mbox.gz` and returns one page of messages in archive order. lore roots a thread at the message you name, and that view is not always the whole thread (a reply whose parent the archive never received is reachable only from some roots), so when the thread contains a cover letter the mbox is re-read from it and the wider view is returned; series, status and summary always do this. lore's `/all/` view of a thread holds one copy per inbox the message reached (a B4 relay copy plus the list copy, say), so entries are de-duplicated by Message-ID before they are counted, paged or cursored, and the summary sees the same distinct messages. `body_mode` is `headers`, `preview` (default) or `full`; `full` is bounded too (20,000 characters per message, 60,000 for the page) unless `max_body_chars` / `max_total_chars` raise it, and a body that still does not fit carries `body_truncated` with a `body_omitted_reason` of `per_message_limit` or `total_budget_exhausted`; quoted replies and diffs are omitted unless requested; `next_cursor` continues the walk. Each message reports `body_decoding` and `body_undecodable`, so a withheld body is never returned as garbled text. The page reports `page_truncated` (messages are missing from this page) and `body_truncated` / `body_truncated_count` (bodies cut short or withheld) separately; `truncated` is the old combined flag, kept for compatibility.

`message_id` accepts either a raw Message-ID or an HTTPS URL on the exact host `lore.kernel.org` — a message view (`/all/<id>/`), a raw/thread/Atom endpoint, or the thread view a browser shows (`/all/<id>/T/`). It is at most 998 characters, the same bound the input schema publishes. Identity fields (`message_id`, `in_reply_to`) are bare — `abc@example.com`, not `<abc@example.com>` — in every tool, so results can be joined on them; the `headers` array keeps the raw header text. Arbitrary URLs are never fetched. `list` is validated before it is used in the request path.

A mail reposted by a relay (B4 Relay, `devnull+...@kernel.org`) has the relay in `From`. The author is kept separate: `lore_get_message` and `lore_get_thread` return `original_from` (from `X-Original-From`, the header b4 itself reads), and the series, status and summary report the author rather than the relay.

## Runtime limits

- Upstream requests time out after 15 seconds.
- Search: `group_by_subject` groups hits by normalized subject (`group_by_thread` is a deprecated alias; it never grouped by thread). This is approximate — lore's Atom has no thread id, so equal subjects merge and a changed subject is not joined — and the response says so.
- Atom response: read as a stream; only the requested entries are kept, and each entry's `<content>` is cut to a short snippet. A 32 MiB stream cap bounds the worst case.
- Raw message: 16 MiB maximum fetched (one message is held in memory); the body and raw text returned to the tool are clipped independently (100,000 characters each).
- Thread mbox: streamed. The guards are 32 MiB compressed and 64 MiB decompressed (time and CPU bounds, not memory: messages are parsed one at a time, and a page keeps at most 16 MiB of raw message bytes).
- Thread mbox: a single message is also bounded at 16 MiB while it is being assembled. Without that, one oversized message is held in memory in full before any page limit could reject it, and a message whose body is one unwrapped line is bounded only by the whole-stream limit.
- Series / status / summary read every message of the thread (bodies up to 100,000 characters each) because trailers and verdicts sit anywhere in a body, so those three tools hold the thread's text, not one page of it. A thread near the 64 MiB decompressed limit can therefore hold tens of MiB of text; use `lore_get_thread` to read such a thread a page at a time.
- Thread output: paged (default 10 messages per page, max 50); default body is a 1,000-character preview per message and a 60,000-character budget per page. `max_body_chars` is honored up to 100,000 — the parser keeps what was asked for and the page then clips to it, so a long body is not cut at an internal 40,000-character ceiling any more. Raise `max_total_chars` as well when asking for long bodies on several messages.
- MIME parser nesting, headers, parts, forwarded-message nesting, and forwarded-address counts are bounded.

These are application-level guardrails, not a substitute for testing against unusually large real-world patch threads. In particular, Workers has a 128 MiB isolate memory limit; do not raise the mbox limits casually.

## Setup

Requires Node.js 24+ and pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test     # node --test test/*.test.ts
```

The tests run on Node's built-in runner against the TypeScript sources directly (Node strips the
types; there is no test framework and no build step), so a test file imports `./harness.ts` for the
few helpers the runner does not have: `expect` (over `node:assert`) and global stubs. The glob is
`test/*.test.ts` rather than `test/*`: a bare `test/*` also passes the `test/fixtures` directory to
the runner, which Node 24 tries to load as a module and fails (the fixture blobs are data, not
tests).

Run locally:

```sh
pnpm dev
```

The MCP endpoint is `http://localhost:8787/mcp`. No authentication is required.

## Deploy

Two deploy targets run the same handler (`src/index.ts`):

- Cloudflare Workers: `pnpm deploy` (endpoint `https://<worker-name>.<account>.workers.dev/mcp`).
- Vercel: pushes to `main` deploy automatically; the endpoint is `https://<project>.vercel.app/api/mcp`.

### Authentication: intentionally disabled

Authentication is disabled on purpose. The server is a public, read-only relay of public lore.kernel.org data. OAuth is not implemented, so the choice is between OAuth and no authentication. The bearer-token check in `src/index.ts` is commented out, and the tests assert that requests without a token succeed.

Because the endpoint is public, abuse (repeated large thread downloads, heavy searches) is limited at the platform level instead: configure a rate-limit rule for the Worker route (Cloudflare) or the Vercel project (Firewall rate limiting). Re-enable the token check and set `MCP_AUTH_TOKEN` if the endpoint should become private.

## Dependency choices

Versions are exact-pinned because the Cloudflare Agents package declares `@modelcontextprotocol/server` as an optional peer dependency at an exact version. `agents@0.35.1` pairs with `@modelcontextprotocol/server@2.4.0`; do not upgrade that MCP package independently until the Agents peer version is updated.

- `agents`: Cloudflare's stateless Streamable HTTP handler (`agents/mcp/server`).
- `@modelcontextprotocol/server`: MCP SDK v2 `McpServer` and tool registration.
- `zod`: input schema validation used by the MCP SDK.
- `fast-xml-parser`: Atom XML parsing. Entity expansion is disabled because the response is external input.
- `postal-mime`: RFC 5322/MIME parser, including encoded headers and multipart body decoding.

The Worker uses `DecompressionStream("gzip")`, which is part of the Workers runtime. A compatibility date on or after 2026-08-04 enables Node.js compatibility by default; this implementation does not require Node.js built-ins directly.

## Known differences / follow-up validation

- The original Python implementation used a regex-based Atom parser and a small custom header parser. This port uses an XML parser and a MIME parser, so malformed-message recovery and normalization can differ; test representative archived messages before treating it as byte-for-byte equivalent.
- Both message paths decode one message the same way, through `normalizeMboxChunk()` in `src/lore/mbox.ts`: the mbox envelope line is stripped and the body's mboxrd `>From ` quoting is reversed. A thread is returned in archive order, but no reply tree is inferred.
- Quoted replies and diffs are omitted from thread bodies unless requested. A diff is recognized by one rule (`isDiffStart()` in `src/lore/diff.ts`), shared with the patch-status scan, so a unified diff without `diff --git` headers is omitted too instead of being shipped while the status scan ignores it. Recognized formats: unified hunks (bounded by the line counts their header declares), combined merge hunks (`diff --cc` / `@@@`), binary patches (`GIT binary patch` + `literal N` / `delta N` payload), and the extended headers (index, modes, similarity/dissimilarity, rename, copy). Prose written under a patch stays prose, including a bullet that starts with `- `.
- Attachment content is intentionally omitted; only metadata and decoded size are returned.
- No alternate lore mirror is attempted. HTTP 404/429 and non-success upstream statuses are surfaced as tool errors.
- The test suite covers URL validation, Atom extraction, and mboxrd splitting/unescaping. Live lore requests and a deployed Workers run are not performed by these tests.

For a protocol-level smoke test, connect an MCP client to the endpoint and call `lore_search` against `all` with a narrow query.
