# lore-kernel-mcp (Cloudflare Workers)

A stateless MCP server for the Public Inbox HTTP interfaces exposed by `lore.kernel.org`.
It deliberately does not mirror or index the archive. All search and message data are fetched live.

## Tools

- `lore_search`: Public Inbox Atom search. Free-form `query` plus structured filters `from`, `to`, `cc`, `subject`, `after`, `before` (mapped to `f:`, `t:`, `c:`, `s:`, `d:`). Pages with `limit` / `offset`; returns `has_more` and `next_offset`.
- `lore_get_message`: fetches `/all/<Message-ID>/raw`, parses RFC 5322/MIME, and returns headers, decoded subject/addresses, body, and attachment metadata. Raw message text is included, capped at 100,000 characters.
- `lore_get_thread`: fetches `/all/<Message-ID>/t.mbox.gz` and returns one page of messages in archive order. `body_mode` is `headers`, `preview` (default) or `full`; quoted replies and diffs are omitted unless requested; `max_body_chars` and `max_total_chars` bound the output; `next_cursor` continues the walk. Each message reports `body_decoding` and `body_undecodable`, so a withheld body is never returned as garbled text.

`message_id` accepts either a raw Message-ID or an HTTPS URL on the exact host `lore.kernel.org`. Arbitrary URLs are never fetched. `list` is validated before it is used in the request path.

## Runtime limits

- Upstream requests time out after 15 seconds.
- Atom response: read as a stream; only the requested entries are kept, and each entry's `<content>` is cut to a short snippet. A 32 MiB stream cap bounds the worst case.
- Raw message: 2 MiB maximum, with body and raw text independently clipped for tool output.
- Thread mbox: 4 MiB compressed / 8 MiB decompressed maximum (the whole thread must fit; see unresolved items).
- Thread output: paged (default 10 messages per page, max 50); default body is a 1,000-character preview per message and a 60,000-character budget per page.
- MIME parser nesting, headers, parts, forwarded-message nesting, and forwarded-address counts are bounded.

These are application-level guardrails, not a substitute for testing against unusually large real-world patch threads. In particular, Workers has a 128 MiB isolate memory limit; do not raise the mbox limits casually.

## Setup

Requires Node.js 22+ and pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test
```

Copy `.dev.vars.example` to `.dev.vars` (the latter is gitignored), then set a local token:

```sh
cp .dev.vars.example .dev.vars
```

```dotenv
MCP_AUTH_TOKEN=replace-with-a-long-random-token
```

Generate a token with:

```sh
openssl rand -hex 32
```

Run locally:

```sh
pnpm dev
```

The MCP endpoint is `http://localhost:8787/mcp`. Send `Authorization: Bearer <token>` on every MCP request.

## Deploy

```sh
pnpm wrangler login
pnpm wrangler secret put MCP_AUTH_TOKEN
pnpm deploy
```

The deployed endpoint is `https://<worker-name>.<account>.workers.dev/mcp`.

The bearer token is required even when running locally. This avoids accidentally deploying an unauthenticated public proxy that can relay arbitrary archive searches and large thread downloads. CORS is not authentication.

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
- Thread parsing reverses mboxrd `>From ` quoting in the message body. It returns archive order, but does not infer a reply tree.
- Attachment content is intentionally omitted; only metadata and decoded size are returned.
- No alternate lore mirror is attempted. HTTP 404/429 and non-success upstream statuses are surfaced as tool errors.
- The test suite covers URL validation, Atom extraction, and mboxrd splitting/unescaping. Live lore requests and a deployed Workers run are not performed by these tests.

For a protocol-level smoke test, run the Worker and connect with an MCP client that can send the bearer Authorization header, then call `lore_search` against `all` with a narrow query.
