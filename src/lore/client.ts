import { LORE_ORIGIN, MAX_RAW_BYTES, MAX_RAW_CHARS } from "./limits.ts";
import { AtomReducer, parseAtomFeed } from "./atom.ts";
import {
  assertUsableResponse,
  checkedResponseBytes,
  classifyDecompressionError,
  contentLengthOf,
  fetchLoreResponse,
  formatUpstreamReport,
  guardedStream,
  readPreview,
  readStreamWithLimit,
  type LoreResponse
} from "./http.ts";
import { buildSearchQuery, type SearchFilters } from "./query.ts";
import { loreMessageUrl, normalizeMessageId, validateListName } from "./message-id.ts";
import { firstMessageId, firstSubject } from "./email.ts";
import { isRelayCopy, messageIdKey } from "./identity.ts";
import type { ParsedLoreMessage, LoreSearchItem, LoreSearchResult } from "./types.ts";
import { LoreError } from "./types.ts";
import { iterateMboxStream } from "./mbox-stream.ts";
import { normalizeMboxChunk, splitMboxrd } from "./mbox.ts";
import { assembleThreadPage, parseBodyChars, threadWindow, type ThreadPage, type ThreadRequest, type ThreadWindow } from "./thread.ts";
import { normalizeMid, parseSubject, recordOf, type ThreadRecord } from "./records.ts";
import { MAX_PAGE_RAW_BYTES, MAX_MESSAGE_BODY_CHARS, MAX_COMPRESSED_MBOX_BYTES, MAX_DECOMPRESSED_MBOX_BYTES } from "./limits.ts";
import { parseLoreMessage, recoverHeaderFields } from "./email.ts";

/** Upper bound on bytes read from one Atom search response. Entries beyond the page are never read. */
export const MAX_ATOM_STREAM_BYTES = 32 * 1024 * 1024;

export interface SearchInput extends SearchFilters {
  list: string;
  limit: number;
  offset: number;
}

/** lore answers an empty search with an HTML page that says so (HTTP 404 for a plain query). */
const NO_RESULTS_RE = /No results found/i;

/** How much of an HTML answer is examined for that "No results found" page. */
const NO_RESULTS_PREVIEW_BYTES = 16_384;

/**
 * Decide whether a search response is the "No results found" page, and otherwise hand it to the
 * usual status/HTML checks. lore answers an empty search with HTML, so the body is read once here
 * and that same preview is what the error report shows - a Response used to be rebuilt from it,
 * which lost the body (and any read failure) for everything downstream.
 */
async function assertSearchResponse(upstream: LoreResponse, requestUrl: string): Promise<"empty" | "atom"> {
  const response = upstream.response;
  const contentType = response.headers.get("content-type") ?? "";
  const looksHtml = /^\s*text\/html\b/i.test(contentType);
  if (!looksHtml || (response.status !== 404 && !response.ok)) {
    await assertUsableResponse(response, "lore search", requestUrl, {
      elapsedMs: upstream.elapsedMs,
      signal: upstream.signal
    });
    return "atom";
  }

  const preview = await readPreview(response, NO_RESULTS_PREVIEW_BYTES, {
    label: "lore search",
    requestUrl,
    elapsedMs: upstream.elapsedMs,
    signal: upstream.signal
  });
  if (!preview.error && NO_RESULTS_RE.test(new TextDecoder("utf-8", { fatal: false }).decode(preview.bytes))) {
    return "empty";
  }
  // Not the empty-result page: let the usual checks describe it, with the preview we already have.
  await assertUsableResponse(response, "lore search", requestUrl, {
    elapsedMs: upstream.elapsedMs,
    signal: upstream.signal,
    preview
  });
  return "atom";
}

/**
 * Read an Atom response, keeping only the first `maxEntries` entries and short snippets. The
 * response has already passed `assertSearchResponse()`; this only reads the feed.
 */
async function readAtomEntries(
  response: Response,
  maxEntries: number,
  requestUrl: string,
  elapsedMs: number,
  signal?: AbortSignal
): Promise<string> {
  const body = response.body;
  if (!body) throw new LoreError("lore search: response body is empty", { kind: "upstream_unavailable" });
  // Read the feed through the same guard as every other body: a search whose results stop arriving
  // after the headers must be reported as a timeout, not as an internal error.
  const stream = guardedStream(body, "lore search", { requestUrl, elapsedMs, signal });

  const reducer = new AtomReducer(maxEntries);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const reader = stream.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reducer.push(decoder.decode());
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_ATOM_STREAM_BYTES) {
        throw new LoreError(
          `lore search: response exceeded ${MAX_ATOM_STREAM_BYTES} bytes before ${maxEntries} entries were found. ` +
            "Narrow the query with from / to / cc / subject / after / before, or search a single list.",
          { kind: "response_too_large" }
        );
      }
      if (reducer.push(decoder.decode(value, { stream: true }))) break;
    }
  } finally {
    try { await reader.cancel(); } catch { /* best-effort: the rest of the feed is not needed */ }
  }
  return reducer.finish();
}

/** lore's own per-request cap for an Atom page; also the ceiling on `limit` in the tool schema. */
export const ATOM_PAGE_MAX = 20;

/** Upstream requests one search call may make while filling a page with distinct messages. */
const MAX_SEARCH_SCAN_REQUESTS = 8;

/**
 * Fetch one Atom page and return its entries, with the usual error reports. `total` is what lore's
 * OpenSearch totalResults says for the query (null when the feed does not carry it): it counts lore's
 * entries, so the relay copies that the scan drops are included in it.
 */
async function fetchSearchEntries(
  list: string,
  query: string,
  offset: number,
  limit: number
): Promise<{ items: LoreSearchItem[]; total: number | null }> {
  const url = new URL(`/${list}/`, LORE_ORIGIN);
  url.searchParams.set("x", "A");
  url.searchParams.set("q", query);
  url.searchParams.set("l", String(limit));
  if (offset > 0) url.searchParams.set("o", String(offset));

  const upstream = await fetchLoreResponse(url, "application/atom+xml, application/xml;q=0.9, */*;q=0.1");
  try {
    if (await assertSearchResponse(upstream, url.toString()) === "empty") return { items: [], total: 0 };
    const xml = await readAtomEntries(upstream.response, limit, url.toString(), upstream.elapsedMs, upstream.signal);
    try {
      // An offset past the last result is an empty feed: "</feed>" alone, or nothing for an empty page.
      const trimmed = xml.trim();
      if (trimmed === "" || trimmed === "</feed>") return { items: [], total: null };
      const feed = parseAtomFeed(xml);
      return { items: feed.items, total: feed.total };
    } catch (error) {
      throw new LoreError(
        formatUpstreamReport({
          kind: "parse_failed",
          label: "lore search returned a body that is not an Atom feed",
          requestUrl: url.toString(),
          status: upstream.response.status,
          statusText: upstream.response.statusText,
          headers: upstream.response.headers,
          elapsedMs: upstream.elapsedMs,
          networkError: error instanceof Error ? error.message : String(error),
          hint: "The response was 2xx and not HTML, but it did not parse as Atom. The upstream format may have changed."
        }),
        { cause: error, kind: "parse_failed" }
      );
    }
  } finally {
    upstream.cleanup();
  }
}

export async function searchLore(input: SearchInput): Promise<LoreSearchResult> {
  const list = validateListName(input.list);
  const query = buildSearchQuery(input);

  // lore indexes a mail once per inbox it reached, so one message can be two entries (the relay's
  // copy and the author's). The scan therefore walks lore's order and keeps one entry per
  // Message-ID: it reads past the end of the page when that is what it takes to fill `limit` with
  // distinct messages, and it also swallows the copies that trail the last one it kept, so the next
  // call (which continues after everything read) does not hand the same mail back.
  const kept: LoreSearchItem[] = [];
  const positions = new Map<string, number>();
  let duplicatesRemoved = 0;
  let cursor = input.offset;
  let exhausted = false;
  let quotaReached = false;
  let total: number | null = null;

  for (let request = 0; request < MAX_SEARCH_SCAN_REQUESTS; request += 1) {
    const want = Math.min(ATOM_PAGE_MAX, Math.max(input.limit, kept.length + 1));
    const page = await fetchSearchEntries(list, query, cursor, want);
    const items = page.items;
    if (request === 0) total = page.total;
    if (items.length === 0) {
      exhausted = true;
      break;
    }
    let stop = false;
    for (const item of items) {
      const key = messageIdKey(item.message_id);
      const at = key === null ? undefined : positions.get(key);
      if (at !== undefined) {
        // Another copy of a mail already taken: merge it, preferring the one that names the author.
        duplicatesRemoved += 1;
        if (isRelayCopy(kept[at]!) && !isRelayCopy(item)) kept[at] = item;
        cursor += 1;
        continue;
      }
      if (quotaReached) {
        // The page is full: this is the first message the next call should see.
        stop = true;
        break;
      }
      if (key !== null) positions.set(key, kept.length);
      kept.push(item);
      cursor += 1;
      if (kept.length === input.limit) quotaReached = true;
    }
    if (stop) break;
    if (items.length < want) {
      exhausted = true;
      break;
    }
  }

  const hasMore = !exhausted;

  return {
    list,
    query,
    offset: input.offset,
    limit: input.limit,
    total,
    count: kept.length,
    has_more: hasMore,
    next_offset: hasMore ? cursor : null,
    duplicates_removed: duplicatesRemoved,
    items: kept.map((item) => (isRelayCopy(item) ? { ...item, relay: true } : item))
  };
}

export async function fetchRawMessage(messageIdInput: string): Promise<{
  messageId: string;
  bytes: Uint8Array;
}> {
  const messageId = normalizeMessageId(messageIdInput);
  const url = loreMessageUrl(messageId, "raw");
  const upstream = await fetchLoreResponse(url, "message/rfc822, text/plain;q=0.9, */*;q=0.1");
  try {
    const bytes = await checkedResponseBytes(
      upstream.response, MAX_RAW_BYTES, "lore message", url.toString(), upstream.elapsedMs, upstream.signal
    );
    return { messageId, bytes };
  } finally {
    upstream.cleanup();
  }
}

/** Decompressed t.mbox.gz as a stream. `done` releases the upstream request. */
async function fetchThreadStream(messageId: string): Promise<{ stream: ReadableStream<Uint8Array>; done: () => void }> {
  const url = loreMessageUrl(messageId, "t.mbox.gz");
  const upstream = await fetchLoreResponse(url, "application/gzip, application/octet-stream;q=0.9, */*;q=0.1");
  const response = upstream.response;
  try {
    await assertUsableResponse(response, "lore thread", url.toString(), {
      elapsedMs: upstream.elapsedMs,
      signal: upstream.signal
    });
    if (!response.body) throw new LoreError("lore thread: response body is empty", { kind: "upstream_unavailable" });

    const contentLength = contentLengthOf(response.headers);
    if (contentLength !== null && contentLength > MAX_COMPRESSED_MBOX_BYTES) {
      try { await response.body.cancel(); } catch { /* best-effort cancellation */ }
      throw new LoreError("lore thread: compressed mbox exceeds size limit", { kind: "response_too_large" });
    }

    let compressedBytes = 0;
    const boundedCompressed = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        compressedBytes += chunk.byteLength;
        if (compressedBytes > MAX_COMPRESSED_MBOX_BYTES) {
          throw new LoreError("lore thread: compressed mbox exceeds size limit", { kind: "response_too_large" });
        }
        controller.enqueue(chunk);
      }
    }));
    // The mbox is read long after this function returns, so failures are classified here rather
    // than reaching the tool layer as internal errors. The two layers are separate: a transport
    // failure (timeout, reset, short read) is retryable, while a body that arrived complete and
    // still does not decode is not.
    let transportComplete = false;
    const context = {
      requestUrl: url.toString(),
      elapsedMs: upstream.elapsedMs,
      signal: upstream.signal
    };
    const transport = guardedStream(boundedCompressed, "lore thread", context, {
      onEnd: () => { transportComplete = true; }
    });
    const decompressed = transport.pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
    );
    return {
      stream: guardedStream(decompressed, "lore thread", context, {
        classify: (error) => classifyDecompressionError(error, "lore thread", {
          ...context,
          transportComplete,
          bytesRead: compressedBytes,
          expectedBytes: contentLength
        })
      }),
      done: upstream.cleanup
    };
  } catch (error) {
    upstream.cleanup();
    throw error;
  }
}

function unparsedMessage(index: number, reason: string, bytes: Uint8Array): ParsedLoreMessage {
  // Keep the message identifiable even though the MIME parser rejected it: the Message-ID is what
  // lets the rest of the tool (thread paging, series, status, summary) refer to it at all.
  const recovered = recoverHeaderFields(bytes);
  return {
    message_id: recovered.message_id, subject: recovered.subject, from: null, sender: null, to: [], cc: [],
    date: recovered.date,
    in_reply_to: recovered.in_reply_to, references: recovered.references, mailing_list: null, headers: [],
    content_type: null, transfer_encoding: null, charset: null,
    body_decoding: "undecodable", body_undecodable: true,
    body_note: `Message ${index} could not be parsed (${reason}); headers were recovered from the raw bytes.`,
    parse_error: reason,
    body: "", body_truncated: false, attachments: []
  };
}

/**
 * Key used to drop the extra copies of one mail. lore's /all/ view of a thread holds a copy per
 * inbox the message reached (B4 Relay plus the list, say), so a 14-entry mbox can be 9 messages.
 * A message without a Message-ID cannot be matched, so it is kept as its own entry.
 */
function dedupeKey(bytes: Uint8Array, index: number): string {
  return messageIdKey(firstMessageId(bytes)) ?? `#${index}`;
}

async function parseMessageBytes(index: number, bytes: Uint8Array, bodyLimit: number): Promise<ParsedLoreMessage> {
  try {
    return await parseLoreMessage(bytes, { bodyLimit, includeRaw: false });
  } catch (error) {
    return unparsedMessage(index, error instanceof Error ? error.message : "unknown error", bytes);
  }
}

/**
 * Decide whether a later duplicate delivery should supersede the kept copy. The incoming raw score
 * must be strictly higher AND the copy must parse: a higher-score but malformed duplicate never
 * evicts a valid incumbent, so the thread page and records paths keep the same Message-ID result
 * instead of one returning a parse error and the other a valid message. Returns the verified
 * replacement (raw bytes, parsed message and delivery score), or null when the incumbent stays
 * (tie/lower score or an unparseable candidate).
 */
async function chooseBetterCopy(
  incumbent: { index: number; score: number },
  incomingBytes: Uint8Array,
  bodyLimit: number
): Promise<{ bytes: Uint8Array; parsed: ParsedLoreMessage; score: number } | null> {
  const incomingScore = rawCopyScore(incomingBytes);
  if (incomingScore <= incumbent.score) return null;
  const parsed = await parseMessageBytes(incumbent.index, incomingBytes, bodyLimit);
  // The list copy is malformed: keep the valid incumbent rather than swapping in a parse failure.
  if (parsed.parse_error) return null;
  const score = copyDeliveryScore(parsed);
  if (score <= incumbent.score) return null;
  return { bytes: incomingBytes, parsed, score };
}

/**
 * The List-Id of the B4 Relay's own submission archive ("B4 Relay Submissions
 * <b4-sent.feeds.kernel.org>"). That inbox records what the relay endpoint received; it is not the
 * discussion list the patch was posted to, so its List-Id must not be reported as the message's list
 * when a list-delivered copy also exists.
 */
const RELAY_FEED_LIST_RE = /b4-sent\.feeds\.kernel\.org/i;

function hasHeaderName(message: ParsedLoreMessage, name: string): boolean {
  const wanted = name.toLowerCase();
  return message.headers.some((header) => header.name.toLowerCase() === wanted);
}

/** Header-only delivery signals, shared by parsed messages and raw thread-stream copies. */
interface DeliverySignals {
  listId: string | null;
  hasMailingListHeader: boolean;
  hasEndpointReceived: boolean;
  hasOriginalFrom: boolean;
}

function isRelayFeedListId(listId: string | null | undefined): boolean {
  return !!listId && RELAY_FEED_LIST_RE.test(listId);
}

/**
 * The relay submission archive: the B4-sent feed, or an endpoint trail without list delivery.
 * X-Mailing-List is added by the list server only when it actually delivers to a list.
 */
function isRelayArchive(s: DeliverySignals): boolean {
  return isRelayFeedListId(s.listId)
    || (s.hasEndpointReceived && !s.hasMailingListHeader);
}

/**
 * Score one inbox copy by how far it is the list-delivered representation lore_get_message and the
 * thread tools should report. The list-delivered copy carries X-Mailing-List, the real list List-Id
 * and, for a relayed mail, X-Original-From; the relay's own submission archive carries the feed
 * List-Id and none of the list headers. Copies that tie (a cross-post to several lists) keep the
 * first, archive order. Shared by /raw parsed copies and raw thread-stream dedupe.
 */
function scoreDelivery(s: DeliverySignals): number {
  const archive = isRelayArchive(s);
  let score = 0;
  if (s.hasMailingListHeader) score += 3;
  if (s.listId && !archive) score += 1;
  if (s.hasOriginalFrom) score += 1;
  if (archive) score -= 3;
  return score;
}

function copyDeliveryScore(message: ParsedLoreMessage): number {
  return scoreDelivery({
    listId: message.mailing_list,
    hasMailingListHeader: hasHeaderName(message, "x-mailing-list"),
    hasEndpointReceived: hasHeaderName(message, "x-endpoint-received"),
    hasOriginalFrom: !!message.original_from,
  });
}

/** Header scan bound for scoring a raw thread-stream copy without decoding its body. */
const RAW_DELIVERY_HEADER_BYTES = 64 * 1024;

/** Delivery score for a raw RFC5322 chunk (the mboxrd envelope is already split off). */
function rawCopyScore(bytes: Uint8Array): number {
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, RAW_DELIVERY_HEADER_BYTES));
  const end = head.search(/\r?\n\r?\n/);
  const h = end >= 0 ? head.slice(0, end) : head;
  const hasHeader = (name: string): boolean => new RegExp(`^${name}:`, "im").test(h);
  const listId = /^list-id:\s*([^\r\n]*)/im.exec(h)?.[1]?.trim() ?? null;
  return scoreDelivery({
    listId,
    hasMailingListHeader: hasHeader("x-mailing-list"),
    hasEndpointReceived: hasHeader("x-endpoint-received"),
    hasOriginalFrom: hasHeader("x-original-from"),
  });
}

/**
 * lore's /all/ view serves one mboxrd message per inbox the mail reached, so a cross-posted or
 * relayed Message-ID can come back as several copies in one /raw response. Pick the copy delivered
 * to the real list over the relay's submission archive. The chosen parsed copy keeps every header,
 * so it reports the correct List-Id, X-Mailing-List and X-Original-From, and its body is not polluted
 * by the other copies' headers and text.
 */
export function selectCanonicalCopy(copies: ParsedLoreMessage[]): ParsedLoreMessage {
  if (copies.length === 0) throw new Error("selectCanonicalCopy requires at least one copy");
  let best = copies[0]!;
  let bestScore = copyDeliveryScore(best);
  for (let i = 1; i < copies.length; i += 1) {
    const candidate = copies[i]!;
    const score = copyDeliveryScore(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/**
 * The /raw path, parsed with the same tolerance as the thread path: a message the MIME parser rejects
 * comes back with its recovered headers and `parse_error`, instead of escaping as an unclassified
 * error that the tool layer reports as "internal" for a malformed *upstream* mail. The same mail read
 * through lore_get_thread already behaved this way; one mail must not be describable two ways.
 */
export async function parseRawMessage(
  messageId: string,
  bytes: Uint8Array,
  options: { includeRaw: boolean }
): Promise<ParsedLoreMessage> {
  try {
    // /all/<id>/raw is one mboxrd message per inbox the mail reached. A single copy (the usual case)
    // takes the same single-message path as always; several copies (the B4 Relay submission archive
    // plus the list-delivered copy, say) are split and the list-delivered one is chosen, instead of
    // parsing only the first and leaving the rest embedded in its body.
    const copies = splitMboxrd(bytes);
    if (copies.length <= 1) {
      return await parseLoreMessage(bytes, { fallbackMessageId: messageId, includeRaw: options.includeRaw });
    }
    const parsed = await Promise.all(
      copies.map((chunk) => parseLoreMessage(chunk, { fallbackMessageId: messageId, includeRaw: options.includeRaw }))
    );
    return selectCanonicalCopy(parsed);
  } catch (error) {
    const recovered = unparsedMessage(0, error instanceof Error ? error.message : "unknown error", bytes);
    if (!options.includeRaw) return recovered;
    // The parser gave up, so the raw text is the only faithful copy of the message: send it, cut the
    // same way parseLoreMessage() cuts it, instead of returning an empty document.
    const text = new TextDecoder("utf-8", { fatal: false }).decode(normalizeMboxChunk(bytes));
    const truncated = text.length > MAX_RAW_CHARS;
    return {
      ...recovered,
      raw: truncated ? text.slice(0, MAX_RAW_CHARS) : text,
      raw_truncated: truncated
    };
  }
}

/**
 * One page of a thread. Streams the mbox and keeps only the messages of the requested page, so the
 * whole thread is never held in memory.
 */
/**
 * One pass over the thread lore roots at `messageId`: how many distinct messages it holds, and the
 * raw bytes of the requested window.
 */
async function readThreadPass(
  messageId: string,
  window: ThreadWindow
): Promise<{ total: number; kept: Array<{ index: number; bytes: Uint8Array }>; cover: string | null }> {
  const { stream, done } = await fetchThreadStream(messageId);
  const kept: Array<{ index: number; key: string; bytes: Uint8Array }> = [];
  // Message-ID -> first-seen distinct index and best delivery score; duplicate inbox copies
  // (B4 relay archive + list delivery) collapse to one message, keeping the list-delivered bytes.
  const copies = new Map<string, { index: number; score: number }>();
  let total = 0;
  let keptBytes = 0;
  let cover: string | null = null;
  try {
    for await (const message of iterateMboxStream(stream, MAX_DECOMPRESSED_MBOX_BYTES)) {
      const key = dedupeKey(message.bytes, message.index);
      const incumbent = copies.get(key);
      if (incumbent) {
        // A later delivery of the same Message-ID. The shared helper applies the strict score
        // gate and parse verification, so a malformed high-score copy or a tie leaves the
        // valid incumbent in place (same decision as the records pass).
        const better = await chooseBetterCopy(incumbent, message.bytes, MAX_MESSAGE_BODY_CHARS);
        if (better) {
          incumbent.score = better.score;
          const pos = kept.findIndex((k) => k.key === key);
          if (pos >= 0) {
            const oldLen = kept[pos]!.bytes.byteLength;
            const newLen = better.bytes.byteLength;
            keptBytes += newLen - oldLen;
            if (keptBytes > MAX_PAGE_RAW_BYTES) {
              throw new LoreError(
                `lore thread: the requested page is larger than ${MAX_PAGE_RAW_BYTES} bytes; use a smaller limit`,
                { kind: "response_too_large" }
              );
            }
            kept[pos] = { index: incumbent.index, key, bytes: better.bytes };
          }
        }
        continue;
      }
      // The subject comes out of the header block, so the cover letter is found without parsing
      // every body: a thread rooted at a reply can be narrower than the one rooted at its cover.
      if (cover === null) {
        const subject = firstSubject(message.bytes);
        const info = subject === null ? null : parseSubject(subject);
        if (info?.isPatch && info.index === 0) {
          const id = normalizeMid(firstMessageId(message.bytes));
          if (id && id !== messageId) cover = id;
        }
      }
      // Indices count distinct messages, so a page and a cursor never refer to a duplicate copy.
      const index = total;
      total += 1;
      copies.set(key, { index, score: rawCopyScore(message.bytes) });
      if (index >= window.offset && index < window.offset + window.limit) {
        keptBytes += message.bytes.byteLength;
        if (keptBytes > MAX_PAGE_RAW_BYTES) {
          throw new LoreError(
            `lore thread: the requested page is larger than ${MAX_PAGE_RAW_BYTES} bytes; use a smaller limit`,
            { kind: "response_too_large" }
          );
        }
        kept.push({ index, key, bytes: message.bytes });
      }
    }
  } finally {
    done();
  }
  return { total, kept, cover };
}

/**
 * lore roots a thread at the message you name, and a thread that is missing a parent (a reply to a
 * mail the archive never received) is not reachable from every root: asking for one of its patches
 * returned five messages where the cover letter returns six, with a withdrawal among the missing
 * ones. Series, status and summary therefore read the thread from the earliest cover letter they can
 * see, and keep whichever view holds more messages.
 */
async function widestThreadRoot(
  messageId: string,
  pass: { total: number; kept: Array<{ index: number; bytes: Uint8Array }>; cover: string | null },
  window: ThreadWindow
): Promise<{ total: number; kept: Array<{ index: number; bytes: Uint8Array }> }> {
  if (pass.cover === null) return pass;
  const wider = await readThreadPass(pass.cover, window);
  return wider.total > pass.total ? wider : pass;
}

export async function loadThreadPage(messageIdInput: string, request: ThreadRequest): Promise<ThreadPage> {
  const messageId = normalizeMessageId(messageIdInput);
  const window = threadWindow(messageId, request);
  const parseChars = parseBodyChars(request);
  const first = await readThreadPass(messageId, window);
  const chosen = await widestThreadRoot(messageId, first, window);
  const parsed: ParsedLoreMessage[] = [];
  for (const message of chosen.kept) {
    parsed.push(await parseMessageBytes(message.index, message.bytes, parseChars));
  }
  return assembleThreadPage(messageId, chosen.total, window, parsed, request);
}

/**
 * Every message of a thread as records, for series / status / summary. Bodies are kept up to
 * MAX_MESSAGE_BODY_CHARS each, and messages are parsed one at a time while streaming.
 */
async function readThreadRecords(messageId: string): Promise<ThreadRecord[]> {
  const { stream, done } = await fetchThreadStream(messageId);
  const records: ThreadRecord[] = [];
  // Message-ID -> first-seen index and best delivery score; duplicate inbox copies collapse to one
  // record, keeping the list-delivered representation (B4 relay archive -> list copy).
  const copies = new Map<string, { index: number; score: number }>();
  try {
    for await (const message of iterateMboxStream(stream, MAX_DECOMPRESSED_MBOX_BYTES)) {
      const key = dedupeKey(message.bytes, message.index);
      const incumbent = copies.get(key);
      if (incumbent) {
        // Same strict-better, parse-verified decision as the page pass; a tie or an unparseable
        // higher-score duplicate leaves the valid incumbent record untouched.
        const better = await chooseBetterCopy(incumbent, message.bytes, MAX_MESSAGE_BODY_CHARS);
        if (better) {
          records[incumbent.index] = recordOf(incumbent.index, better.parsed);
          incumbent.score = better.score;
        }
        continue;
      }
      // The same distinct-message indices the thread page uses, so both views agree.
      const index = records.length;
      const parsed = await parseMessageBytes(index, message.bytes, MAX_MESSAGE_BODY_CHARS);
      copies.set(key, { index, score: copyDeliveryScore(parsed) });
      records.push(recordOf(index, parsed));
    }
  } finally {
    done();
  }
  return records;
}

export async function loadThreadRecords(messageIdInput: string): Promise<{ messageId: string; records: ThreadRecord[] }> {
  const messageId = normalizeMessageId(messageIdInput);
  const first = await readThreadRecords(messageId);
  // See widestThreadRoot(): lore's view of a thread can miss messages when it is rooted at a reply
  // whose parent was never archived. Read from the cover letter too and keep the fuller view.
  const cover = first.find((r) => r.subject_info.isPatch && r.subject_info.index === 0 && r.message_id && r.message_id !== messageId);
  if (!cover?.message_id) return { messageId, records: first };
  const wider = await readThreadRecords(cover.message_id);
  return { messageId, records: wider.length > first.length ? wider : first };
}
