# AGENTS.md — lore-mcp / LKML Reader

Guidance for humans and AI agents working on this repository. It captures hard-won
facts about the upstream formats and the invariants that are easy to break. Read the
module map, then follow the rules in **Core invariants** before changing parsing,
threading, dedupe or review logic.

## What this is

A Cloudflare Workers MCP server that reads Linux kernel mailing lists from
[lore.kernel.org](https://lore.kernel.org) (public-inbox). The MCP tools are the
"Lore / LKML Reader" surface: search, get one message, read a thread/page, patch
series, patch status/reviews, and thread summary.

- Runtime: Node `>=24`, TypeScript (strict, `tsc --noEmit`), Cloudflare Workers via wrangler.
- Package manager: pnpm (`packageManager` is pinned; use corepack/pnpm).
- CI (GitHub integration) runs typecheck + the node:test suite + the Workers production
  build; pushing to `main` auto-deploys. `pnpm deploy` is the manual wrangler alternative.

## Commands

```sh
pnpm install
pnpm typecheck     # tsc --noEmit — must be clean
pnpm test          # node --test test/*.test.ts — offline, no network required
pnpm dev           # wrangler dev
pnpm deploy        # wrangler deploy (manual; GitHub auto-deploys main)
```

Secrets/upstream config live in `.dev.vars` / the Workers environment; never commit values.

## Architecture map

- `src/index.ts` — Worker fetch entry.
- `src/server.ts` — MCP server, zod input schemas, tool registration, `toolJson` / `toolError`.
  Tool descriptions are part of the API contract; keep them truthful when behavior changes.
- `src/lore/client.ts` — orchestration: lore HTTP fetch, Atom search, `/raw` and `t.mbox.gz`
  streaming, mbox dedupe and copy preference, `loadThreadPage` / `loadThreadRecords`,
  `parseRawMessage`, `fetchThreadStream`, cursor/window reads.
- `src/lore/http.ts` — `fetchLoreResponse`, timeouts, gzip/decompress error classification,
  bot/Anubis detection, guarded streams.
- `src/lore/limits.ts` — upstream bounds, `LORE_ORIGIN`, `USER_AGENT`.
- `src/lore/query.ts`, `atom.ts`, `xml.ts`, `group.ts` — Xapian/structured query build, Atom/XML
  parsing, subject grouping.
- `src/lore/message-id.ts` — Message-ID normalization and lore URL/list validation.
- `src/lore/email.ts` — `postal-mime` parse (`parseLoreMessage`), header scan /
  `recoverHeaderFields`, bare-base64 handling. `mbox.ts` — mboxrd split, envelope strip,
  `>` From un-quoting. `mbox-stream.ts` — incremental `MboxScanner` / `iterateMboxStream`.
- `src/lore/records.ts` — `recordOf`, `parseSubject`, `questionsOf`, `reviewReportOf`,
  trailers/verdicts/diff masking, `ThreadRecord`. `identity.ts` — `messageIdKey`/`normalizeMid`,
  relay-copy predicates. `status.ts` — patch state, per-patch reviews, `series_reviews`,
  clean/zero-finding handling. `series.ts` — patch/cover grouping. `summary.ts` — thread summary,
  open/answered questions, timeline kinds. `thread.ts` — windowing, cursors, page assembly.
  `analysis.ts` — `patchStatusResult` / `seriesResult` / `summaryResult` composition.
  `types.ts` — `ParsedLoreMessage`, `LoreError`, search/result shapes.
- `test/` — `*.test.ts` run by node:test. `harness.ts` re-exports `describe/it/expect/vi/...`
  (a small shim over `node:test` + mock). `test/fixtures/` holds real public lore
  `.eml` / `.txt` / `.mbox.gz` samples.

---

## Core invariants

### 1. lore / public-inbox wire formats

- **`/raw` is mboxrd, and may be MORE than one message.** Normally it is one message with a
  leading `From mboxrd@z <date>` envelope and mboxrd `>`-quoted `From ` lines;
  `stripMboxEnvelope` + reverse quoting (`normalizeMboxChunk`) decode it. But
  `/all/<id>/raw` can concatenate **one mboxrd message per inbox copy** of the same
  Message-ID (B4 relay archive + list delivery, cross-posts), each with its own
  `From mboxrd@z ` separator. Always `splitMboxrd(bytes)` and choose the canonical copy
  (`selectCanonicalCopy`); never parse only the first chunk or assume a single envelope.
- Thread `t.mbox.gz` is already split per message by `iterateMboxStream` / `MboxScanner`
  (envelope removed). Dedupe stream messages by Message-ID (`dedupeKey` → `messageIdKey`).
- **Identity is one rule everywhere:** a bare token, `<id>`, `id@host`, and
  `<id> (comment)` are the same Message-ID. Use `messageIdKey` / `normalizeMid`; do not
  hand-roll angle/comment stripping in each path.

### 2. B4 Relay and multi-inbox identity

A relayed series has two relevant copies of each patch:

- **Submission archive (b4-sent):** `From: Author <email>` (no `X-Original-From`),
  `List-Id: B4 Relay Submissions <b4-sent.feeds.kernel.org>`, an `X-Endpoint-Received`
  trail, and **no** `X-Mailing-List` / `X-Original-From`.
- **List-delivered copy:** `From: Name via B4 Relay <devnull+...@kernel.org>`,
  `X-Original-From: Author <email>`, `X-Mailing-List: <list>@...`, the real `List-Id`, and
  the same endpoint trail.

Rules:

- Prefer the list-delivered copy with the shared delivery score
  (`scoreDelivery` / `copyDeliveryScore` / `rawCopyScore`): `X-Mailing-List` +3, a real
  (non-archive) `List-Id` +1, `X-Original-From` +1, relay archive −3. Ties (cross-posts,
  identical list copies) keep the first / archive order.
- Relay/archive and AI-review trust must **not** be inferred from bot/local-part names
  alone. Use structural headers (feed List-Id, or endpoint trail without list delivery) and,
  for a report-less aggregate summary, sender corroboration by structured per-patch reviews
  in the same series. Never promote an uncorroborated cover reply to an AI review.
- `X-Original-From` restores the real author over the relay `From`; `recordOf` applies
  `original_from ?? from` to `author_*`. Old U-Boot lists may lack `X-Mailing-List`;
  `List-Id` + `X-Original-From` are sufficient there.

### 3. Streaming dedupe, pagination, and parse-failure symmetry

- Dedupe keeps the **first-seen distinct index, order and total**. Replacing a duplicate's
  bytes/record must never change index, order, `total_count`, or page cursors. The
  `copies: Map<key,{index,score}>` replaces the old `seen` Set for this reason.
- The windowed page pass (`readThreadPass`) retains raw bytes only for the requested page
  (memory bound); `readThreadRecords` holds parsed `ThreadRecord[]`. Both must make the
  SAME better-copy decision via `chooseBetterCopy`: strict score gate **and** parse
  verification. A higher-score but malformed duplicate (`parsed.parse_error`, e.g. nesting
  depth) must never evict a valid incumbent — the page path must not return a parse error
  for a Message-ID while records keeps the good copy. Parse-verify before swapping page
  bytes; keep the valid incumbent on failure.
- One mail must not be describable two ways across `lore_get_message`, `lore_get_thread`,
  patch status and summary. `/raw` and thread parsing share the tolerant
  `parseMessageBytes` → `unparsedMessage` / `recoverHeaderFields` fallback.
- `widestThreadRoot`: a thread rooted at a reply can be narrower than the cover-rooted view;
  re-read from the index-0 cover and keep the wider result.

### 4. Question and review extraction (`records.ts`, `status.ts`, `summary.ts`)

- Mail is hard-wrapped: join continuation lines into logical paragraphs before splitting.
- A question mark can sit **mid-line** followed by rationale
  (`... irq_find_host() returns NULL?  If the parent ...`). Line-end-only detection misses
  it. Treat `?` followed by whitespace/end as a prose terminator; skip URL query marks
  (`?utm_source=`, glued to the next token). One paragraph can contain several short
  questions — split per terminator (e.g. the U-Boot "Is there an issue ...? ... fine right?").
- Strip finding headers/bullets (`- [High]`, `[Severity: …]`, list markers), quoted `>`
  lines, diff/code and trailers. Tab/space-indented excerpts are quoted code/context (some
  bots quote without `>`); a C ternary `cond ? a : b` in such code is **not** a prose
  question. The author's own prose and format=flowed wrap start at column 0.
- Do **not** hard-slice question text at a fixed char count (the old silent 300-char cut lost
  the tail/options). Preserve full text; list-count truncation is already signaled via
  `open_questions_truncated`.
- Severity findings: `- [High] …` bullets and `[Severity: High]` sections are the same
  findings — count one form, don't double count. `reviewReportOf` also reads the opening
  "N potential issues" summary.
- **Zero-finding completion:** "Sashiko has reviewed this patch and found no issues." is a
  clean review: `{ findings: 0, clean: true }`. It becomes timeline kind `review` and review
  history, but a clean review is **not** an open/`under_review` state — history vs unresolved
  state are separate (`reviews.some(r => !r.clean)` drives `under_review`).
- Tie clean detection to the reviewed/found completion sentence. A multi-patch aggregate
  bullet ("Patches 1 and 3: no issues found.") must NOT match the single-patch clean-verdict
  regex and mark the whole mixed series clean.
- Series-wide reviews go to `series_reviews`, kept separate from per-patch `reviews[]` and
  from verdict `series_evidence`. `mentioned_patches` are reference-only; never use them for
  attribution or patch state. Always return arrays (empty, never `undefined`).

### 5. Tests and fixtures

- Tests are **offline**: stub global `fetch`; gzipSync mbox text where every message is
  prefixed with `From mboxrd@z Thu Jan  1 00:00:00 1970\n`, and return
  `new Response(exactArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } })`.
- Node `Buffer.slice()` aliases the shared ~8 KB pool, so handing `gz.slice().buffer` to a
  Response appends pool bytes after the gzip member ("Trailing junk after compressed
  stream"). Copy first: `const body = new Uint8Array(gz);` then use `body.buffer`.
- Prefer saving real public lore messages as `test/fixtures/*.eml` (mboxrd) and parsing via
  `splitMboxrd` + `parseLoreMessage` + `recordOf`, rather than hand-crafting an edge case the
  real data already provides. For a forced MIME parse failure, `deeplyNested(id)` (40 nested
  multipart levels) trips postal-mime's 32-level limit while keeping valid headers.
- Import test APIs from `./harness.ts` (`describe, it, expect, vi, afterEach, ...`);
  `vi.stubGlobal` / `vi.fn` / `vi.unstubAllGlobals` are the mock surface.
- Run `pnpm typecheck` and `pnpm test` before committing. Make per-task commits and push to
  `main` (CI + auto-deploy).

### 6. Live verification and network

- Direct `curl`/fetch to lore can hit the Anubis "Making sure you're not a bot" HTML challenge
  (403). Use the server UA `misc-mcp/1.0 (lore-kernel tool)` (`USER_AGENT` in
  `src/lore/limits.ts`) via node `fetch`; `/raw` and `t.mbox.gz` work from the sandbox with it.
- The `read_url` tool truncates around ~17k chars; for full raw bytes use node fetch +
  `splitMboxrd`, or `curl -A "$USER_AGENT"`.
- Verify thread/dedupe/copy changes end-to-end with the real `loadThreadPage` /
  `loadThreadRecords` against an actual thread id, not only stubbed unit tests — archive
  ordering and relay/list header shapes vary across lists (e.g. old U-Boot lists lack
  `X-Mailing-List`).

## Do not

- Assume `/raw` is a single message, or that the first mbox copy is the list-delivered one.
- Identify relay/AI-review trust from a bot/local-part name alone; require structural
  headers and, for report-less summaries, sender corroboration.
- Change dedupe index, order, total or page cursors when swapping duplicate bytes; keep the
  page and records replacement/parse-failure behavior symmetric.
- Silently truncate extracted question/review text; signal limits explicitly.
- Treat a zero-finding/clean review as an open `under_review` state, or feed aggregate
  per-patch summary bullets into single-patch clean detection.
- Add Sashiko/bot-specific parsers for aggregate wording; prefer generic English patterns and
  structural signals that survive format changes.
