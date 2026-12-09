import { LORE_ORIGIN, MAX_COMPRESSED_MBOX_BYTES, MAX_DECOMPRESSED_MBOX_BYTES, MAX_QUERY_LENGTH, MAX_RAW_BYTES } from "./limits";
import { parseAtomFeed } from "./atom";
import { checkedResponseBytes, fetchLoreResponse, readStreamWithLimit } from "./http";
import { loreMessageUrl, normalizeMessageId, validateListName } from "./message-id";
import type { LoreSearchResult } from "./types";
import { LoreError } from "./types";

export async function searchLore(input: {
  list: string;
  query: string;
  limit: number;
  offset: number;
}): Promise<LoreSearchResult> {
  const list = validateListName(input.list);
  const query = input.query.trim();
  if (!query || query.length > MAX_QUERY_LENGTH) {
    throw new LoreError(`Search query must contain 1-${MAX_QUERY_LENGTH} characters`);
  }

  const url = new URL(`/${list}/`, LORE_ORIGIN);
  url.searchParams.set("x", "A");
  url.searchParams.set("q", query);
  url.searchParams.set("n", String(input.limit));
  url.searchParams.set("o", String(input.offset));

  const upstream = await fetchLoreResponse(url, "application/atom+xml, application/xml;q=0.9, */*;q=0.1");
  let feed;
  try {
    const bytes = await checkedResponseBytes(upstream.response, 2 * 1024 * 1024, "lore search");
    const xml = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    feed = parseAtomFeed(xml);
  } finally {
    upstream.cleanup();
  }

  return {
    list,
    query,
    offset: input.offset,
    limit: input.limit,
    total: feed.total,
    count: feed.items.length,
    items: feed.items
  };
}

export async function fetchRawMessage(messageIdInput: string): Promise<{
  messageId: string;
  bytes: Uint8Array;
}> {
  const messageId = normalizeMessageId(messageIdInput);
  const upstream = await fetchLoreResponse(loreMessageUrl(messageId, "raw"), "message/rfc822, text/plain;q=0.9, */*;q=0.1");
  try {
    const bytes = await checkedResponseBytes(upstream.response, MAX_RAW_BYTES, "lore message");
    return { messageId, bytes };
  } finally {
    upstream.cleanup();
  }
}

export async function fetchThreadMbox(messageIdInput: string): Promise<{
  messageId: string;
  bytes: Uint8Array;
}> {
  const messageId = normalizeMessageId(messageIdInput);
  const upstream = await fetchLoreResponse(loreMessageUrl(messageId, "t.mbox.gz"), "application/gzip, application/octet-stream;q=0.9, */*;q=0.1");
  const response = upstream.response;
  try {
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* best-effort cancellation */ }
      if (response.status === 404) throw new LoreError("lore thread: not found (HTTP 404)");
      if (response.status === 429) throw new LoreError("lore thread: upstream rate limit (HTTP 429)");
      throw new LoreError(`lore thread: upstream returned HTTP ${response.status}`);
    }
    if (!response.body) throw new LoreError("lore thread: response body is empty");

    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_COMPRESSED_MBOX_BYTES) {
      try { await response.body.cancel(); } catch { /* best-effort cancellation */ }
      throw new LoreError("lore thread: compressed mbox exceeds size limit");
    }

    let compressedBytes = 0;
    const boundedCompressed = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        compressedBytes += chunk.byteLength;
        if (compressedBytes > MAX_COMPRESSED_MBOX_BYTES) {
          throw new LoreError("lore thread: compressed mbox exceeds size limit");
        }
        controller.enqueue(chunk);
      }
    }));

    let decompressed: ReadableStream<Uint8Array>;
    try {
      decompressed = boundedCompressed.pipeThrough(new DecompressionStream("gzip"));
    } catch (error) {
      throw new LoreError("lore thread: invalid gzip stream", { cause: error });
    }

    const bytes = await readStreamWithLimit(decompressed, MAX_DECOMPRESSED_MBOX_BYTES, "decompressed lore thread");
    return { messageId, bytes };
  } finally {
    upstream.cleanup();
  }
}
