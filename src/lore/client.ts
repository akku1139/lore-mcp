import { LORE_ORIGIN, MAX_COMPRESSED_MBOX_BYTES, MAX_DECOMPRESSED_MBOX_BYTES, MAX_RAW_BYTES } from "./limits";
import { AtomReducer, parseAtomFeed } from "./atom";
import {
  assertUsableResponse,
  checkedResponseBytes,
  fetchLoreResponse,
  formatUpstreamReport,
  readPreview,
  readStreamWithLimit
} from "./http";
import { splitMboxrd, unescapeMboxrd } from "./mbox";
import { buildSearchQuery, type SearchFilters } from "./query";
import { parseThreadMessage } from "./email";
import { loreMessageUrl, normalizeMessageId, validateListName } from "./message-id";
import type { ParsedLoreMessage, LoreSearchResult } from "./types";
import { LoreError } from "./types";

/** Upper bound on bytes read from one Atom search response. Entries beyond the page are never read. */
export const MAX_ATOM_STREAM_BYTES = 32 * 1024 * 1024;

export interface SearchInput extends SearchFilters {
  list: string;
  limit: number;
  offset: number;
}

/** lore answers an empty search with an HTML page that says so (HTTP 404 for a plain query). */
const NO_RESULTS_RE = /No results found/i;

/** Read an Atom response, keeping only the first `maxEntries` entries and short snippets. */
async function readAtomEntries(initial: Response, maxEntries: number, requestUrl: string, elapsedMs: number): Promise<string> {
  let response = initial;
  const isHtml = /text\/html/i.test(response.headers.get("content-type") ?? "");
  if (isHtml && (response.status === 404 || response.ok)) {
    const preview = await readPreview(response, 16_384);
    if (NO_RESULTS_RE.test(new TextDecoder("utf-8", { fatal: false }).decode(preview.bytes))) return "";
    // Not an empty-result page: rebuild the response so the usual error report can read it.
    response = new Response(preview.bytes.slice().buffer as ArrayBuffer, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  await assertUsableResponse(response, "lore search", requestUrl, elapsedMs);
  const stream = response.body;
  if (!stream) throw new LoreError("lore search: response body is empty", { kind: "upstream_unavailable" });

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

export async function searchLore(input: SearchInput): Promise<LoreSearchResult> {
  const list = validateListName(input.list);
  const query = buildSearchQuery(input);

  const url = new URL(`/${list}/`, LORE_ORIGIN);
  url.searchParams.set("x", "A");
  url.searchParams.set("q", query);
  url.searchParams.set("l", String(input.limit));
  if (input.offset > 0) url.searchParams.set("o", String(input.offset));

  const upstream = await fetchLoreResponse(url, "application/atom+xml, application/xml;q=0.9, */*;q=0.1");
  let items;
  try {
    const xml = await readAtomEntries(upstream.response, input.limit, url.toString(), upstream.elapsedMs);
    try {
      // An offset past the last result is an empty feed: "</feed>" alone, or nothing for an empty page.
      const trimmed = xml.trim();
      items = trimmed === "" || trimmed === "</feed>" ? [] : parseAtomFeed(xml).items;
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

  // lore does not report a total for Atom feeds, so "a full page" is the only signal for more results.
  const hasMore = items.length === input.limit;
  return {
    list,
    query,
    offset: input.offset,
    limit: input.limit,
    total: null,
    count: items.length,
    has_more: hasMore,
    next_offset: hasMore ? input.offset + input.limit : null,
    items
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
    const bytes = await checkedResponseBytes(upstream.response, MAX_RAW_BYTES, "lore message", url.toString(), upstream.elapsedMs);
    return { messageId, bytes };
  } finally {
    upstream.cleanup();
  }
}

async function fetchThreadMbox(messageId: string): Promise<Uint8Array> {
  const url = loreMessageUrl(messageId, "t.mbox.gz");
  const upstream = await fetchLoreResponse(url, "application/gzip, application/octet-stream;q=0.9, */*;q=0.1");
  const response = upstream.response;
  try {
    await assertUsableResponse(response, "lore thread", url.toString(), upstream.elapsedMs);
    if (!response.body) throw new LoreError("lore thread: response body is empty", { kind: "upstream_unavailable" });

    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_COMPRESSED_MBOX_BYTES) {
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

    let decompressed: ReadableStream<Uint8Array>;
    try {
      decompressed = boundedCompressed.pipeThrough(
        new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
      );
    } catch (error) {
      throw new LoreError("lore thread: invalid gzip stream", { cause: error, kind: "parse_failed" });
    }

    return await readStreamWithLimit(decompressed, MAX_DECOMPRESSED_MBOX_BYTES, "decompressed lore thread");
  } finally {
    upstream.cleanup();
  }
}

function unparsedMessage(index: number, reason: string): ParsedLoreMessage {
  return {
    message_id: null,
    subject: null,
    from: null,
    sender: null,
    to: [],
    cc: [],
    date: null,
    in_reply_to: null,
    references: null,
    mailing_list: null,
    headers: [],
    content_type: null,
    transfer_encoding: null,
    charset: null,
    body_decoding: "undecodable",
    body_undecodable: true,
    body_note: `Message ${index} could not be parsed: ${reason}`,
    body: "",
    body_truncated: false,
    attachments: []
  };
}

/** Fetch and parse every message of a thread, in archive order. */
export async function loadThread(messageIdInput: string): Promise<{ messageId: string; messages: ParsedLoreMessage[] }> {
  const messageId = normalizeMessageId(messageIdInput);
  const mbox = await fetchThreadMbox(messageId);
  const chunks = splitMboxrd(mbox);
  const messages: ParsedLoreMessage[] = [];
  for (const [index, chunk] of chunks.entries()) {
    try {
      messages.push(await parseThreadMessage(unescapeMboxrd(chunk)));
    } catch (error) {
      messages.push(unparsedMessage(index, error instanceof Error ? error.message : "unknown error"));
    }
  }
  return { messageId, messages };
}
