import { diffMask } from "./diff.ts";
import { MAX_MESSAGE_BODY_CHARS } from "./limits.ts";
import type { BodyDecoding, ParsedLoreMessage } from "./types.ts";
import { LoreError } from "./types.ts";

export const BODY_MODES = ["headers", "preview", "full"] as const;
export type BodyMode = (typeof BODY_MODES)[number];

export const THREAD_DEFAULTS = {
  limit: 10,
  maxLimit: 50,
  previewBodyChars: 1_000,
  fullBodyChars: 20_000,
  maxTotalChars: 60_000
} as const;

export interface ThreadRequest {
  bodyMode: BodyMode;
  maxBodyChars?: number | undefined;
  maxTotalChars?: number | undefined;
  includeQuoted: boolean;
  includeDiff: boolean;
  offset: number;
  limit: number;
  cursor?: string | undefined;
}

export interface ThreadMessageView {
  index: number;
  message_id: string | null;
  in_reply_to: string | null;
  references: string | null;
  date: string | null;
  /** The From header as archived: for a relayed mail this is the relay. */
  from: unknown;
  /** The author a relay moved out of From ("X-Original-From"), when present. */
  original_from: unknown;
  sender: string | null;
  to: unknown[];
  cc: unknown[];
  subject: string | null;
  mailing_list: string | null;
  content_type: string | null;
  transfer_encoding: string | null;
  charset: string | null;
  body_decoding: BodyDecoding;
  body_undecodable: boolean;
  /** Why the body is missing or was decoded heuristically, when there is something to say. */
  body_note: string | null;
  body: string | null;
  body_chars: number;
  body_truncated: boolean;
  body_omitted_reason: "headers_only" | "total_budget_exhausted" | "per_message_limit" | "undecodable" | null;
  quoted_lines_omitted: number;
  diff_lines_omitted: number;
  original_body_available: boolean;
  parse_error?: string;
}

export interface ThreadPage {
  message_id: string;
  total_count: number;
  offset: number;
  returned_count: number;
  has_more: boolean;
  next_cursor: string | null;
  /** This page is not the whole thread: more messages follow, or the page starts after the first. */
  page_truncated: boolean;
  /** At least one body on this page is incomplete (clipped to a limit, or withheld). */
  body_truncated: boolean;
  /** How many of the returned messages have an incomplete body. */
  body_truncated_count: number;
  /**
   * @deprecated Use page_truncated (messages missing) or body_truncated (bodies cut short).
   * This is page_truncated || body_truncated, which cannot tell the two apart.
   */
  truncated: boolean;
  body_mode: BodyMode;
  messages: ThreadMessageView[];
}

interface CursorPayload {
  v: 1;
  o: number;
  m: string;
  t: number;
}

// base64url without Buffer (Workers may not have nodejs_compat)
function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function encodeCursor(payload: Omit<CursorPayload, "v">): string {
  return toBase64Url(JSON.stringify({ v: 1, ...payload }));
}

export function decodeCursor(cursor: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw new LoreError("cursor is not valid; start again without cursor", { kind: "invalid_cursor" });
  }
  const c = parsed as Partial<CursorPayload>;
  const isIndex = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (c.v !== 1 || !isIndex(c.o) || typeof c.m !== "string" || !isIndex(c.t)) {
    throw new LoreError("cursor is not valid; start again without cursor", { kind: "invalid_cursor" });
  }
  return { v: 1, o: c.o, m: c.m, t: c.t };
}

/** Remove quoted reply lines (leading ">"). Returns the text and how many lines were removed. */
export function stripQuoted(body: string): { text: string; removed: number } {
  let removed = 0;
  const kept = body.split("\n").filter((line) => {
    if (/^\s*>/.test(line)) {
      removed += 1;
      return false;
    }
    return true;
  });
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n"), removed };
}

/**
 * Drop the diff lines and keep everything else. Each contiguous diff block becomes one marker, so
 * prose written after a diff (a reviewer's remark under the patch, a trailer block) survives; the
 * previous version cut the body at the first diff line and lost the rest of the message.
 *
 * Which lines are a diff is diffMask(), the same rule the status scan uses, so a diff without a
 * `diff --git` header is omitted here too instead of being shipped when include_diff=false.
 */
export function stripDiff(body: string): { text: string; removed: number } {
  const lines = body.split("\n");
  const mask = diffMask(lines);
  if (!mask.some(Boolean)) return { text: body, removed: 0 };

  const kept: string[] = [];
  let removed = 0;
  let index = 0;
  while (index < lines.length) {
    if (!mask[index]) {
      kept.push(lines[index]!);
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && mask[end]) end += 1;
    const count = end - index;
    removed += count;
    kept.push(`[diff omitted: ${count} lines; set include_diff=true to see it]`);
    index = end;
  }
  return { text: kept.join("\n"), removed };
}

function viewOf(index: number, message: ParsedLoreMessage): ThreadMessageView {
  return {
    index,
    message_id: message.message_id,
    in_reply_to: message.in_reply_to,
    references: message.references,
    date: message.date,
    from: message.from,
    original_from: message.original_from ?? null,
    sender: message.sender,
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    mailing_list: message.mailing_list,
    content_type: message.content_type,
    transfer_encoding: message.transfer_encoding,
    charset: message.charset,
    body_decoding: message.body_decoding,
    body_undecodable: message.body_undecodable,
    body_note: message.body_note,
    body: null,
    body_chars: 0,
    body_truncated: false,
    body_omitted_reason: null,
    quoted_lines_omitted: 0,
    diff_lines_omitted: 0,
    original_body_available: message.message_id !== null,
    // A MIME parse failure has to be visible: it is not the same as a body that merely could not be
    // decoded, and the reason (nesting depth, part count, ...) is the only diagnostic the caller gets.
    ...(message.parse_error ? { parse_error: message.parse_error } : {})
  };
}

export interface ThreadWindow {
  /** First message index to return. */
  offset: number;
  /** Number of messages to return. */
  limit: number;
  /** Total recorded in the cursor, if one was given; must match the thread when it is read. */
  cursorTotal: number | null;
}

/**
 * How much of each body the parser has to keep for this request. The parser used to stop at
 * MAX_THREAD_BODY_CHARS (40,000) no matter what the caller asked for, so max_body_chars=100000
 * came back as a body cut at 40,000 with body_truncated=true. Parse for what was asked (bounded by
 * the tool's own maximum); the page then clips to the per-message and per-page budgets as before.
 */
export function parseBodyChars(request: ThreadRequest): number {
  const requested = request.maxBodyChars
    ?? (request.bodyMode === "full" ? THREAD_DEFAULTS.fullBodyChars : THREAD_DEFAULTS.previewBodyChars);
  return Math.min(Math.max(requested, 0), MAX_MESSAGE_BODY_CHARS);
}

/**
 * Decide which messages a request needs, before the thread is read. The cursor is checked for
 * the thread it belongs to; its total is checked after reading (see assembleThreadPage).
 */
export function threadWindow(rootMessageId: string, request: ThreadRequest): ThreadWindow {
  if (request.cursor) {
    const cursor = decodeCursor(request.cursor);
    if (cursor.m !== rootMessageId) {
      throw new LoreError("cursor belongs to a different thread; start again without cursor", { kind: "invalid_cursor" });
    }
    return { offset: cursor.o, limit: request.limit, cursorTotal: cursor.t };
  }
  return { offset: request.offset, limit: request.limit, cursorTotal: null };
}

/**
 * Assemble a page from the messages in [window.offset, window.offset + window.limit).
 * `pageMessages` must be exactly those messages, in order.
 */
export function assembleThreadPage(
  rootMessageId: string,
  total: number,
  window: ThreadWindow,
  pageMessages: ParsedLoreMessage[],
  request: ThreadRequest
): ThreadPage {
  if (window.cursorTotal !== null && window.cursorTotal !== total) {
    throw new LoreError(
      `thread changed since the cursor was issued (was ${window.cursorTotal} messages, now ${total}); start again without cursor`,
      { kind: "invalid_cursor" }
    );
  }
  const offset = window.offset;
  if (offset > total) {
    throw new LoreError(`offset ${offset} is beyond the last message (total ${total})`, { kind: "invalid_input" });
  }
  const end = Math.min(total, offset + window.limit);
  if (pageMessages.length !== end - offset) {
    throw new LoreError(`internal: expected ${end - offset} page messages, got ${pageMessages.length}`, { kind: "parse_failed" });
  }
  const hasMore = end < total;
  const perMessageDefault = request.bodyMode === "full" ? THREAD_DEFAULTS.fullBodyChars : THREAD_DEFAULTS.previewBodyChars;
  const perMessageLimit = request.maxBodyChars ?? perMessageDefault;
  let budget = request.maxTotalChars ?? THREAD_DEFAULTS.maxTotalChars;

  const views: ThreadMessageView[] = [];
  let bodiesTruncated = 0;

  for (const [position, message] of pageMessages.entries()) {
    const view = viewOf(offset + position, message);
    // Asked for no bodies: every body is omitted by request, so nothing here is "truncated" — even
    // a body the parser could not decode, which the caller did not want anyway.
    if (request.bodyMode === "headers") {
      view.body_omitted_reason = "headers_only";
      views.push(view);
      continue;
    }
    if (message.body_undecodable) {
      view.body_omitted_reason = "undecodable";
      // Withheld is not "complete": keep body_truncated consistent with body_truncated_count.
      view.body_truncated = true;
      views.push(view);
      bodiesTruncated += 1;
      continue;
    }

    let text = message.body;
    if (!request.includeQuoted) {
      const stripped = stripQuoted(text);
      text = stripped.text;
      view.quoted_lines_omitted = stripped.removed;
    }
    if (!request.includeDiff) {
      const stripped = stripDiff(text);
      text = stripped.text;
      view.diff_lines_omitted = stripped.removed;
    }

    if (budget <= 0) {
      view.body_omitted_reason = "total_budget_exhausted";
      view.body_truncated = text.length > 0;
      views.push(view);
      if (view.body_truncated) bodiesTruncated += 1;
      continue;
    }

    const allowed = Math.min(perMessageLimit, budget);
    const truncated = text.length > allowed || message.body_truncated;
    const shown = text.slice(0, allowed);
    view.body = shown;
    view.body_chars = shown.length;
    view.body_truncated = truncated;
    // Say which budget cut the body. Only withholding used to carry a reason, so the field the tool
    // description points at ("see each message's body_omitted_reason") was null in exactly the case
    // a caller needs it: a body that was cut.
    if (text.length > allowed) {
      view.body_omitted_reason = allowed < perMessageLimit ? "total_budget_exhausted" : "per_message_limit";
    } else if (message.body_truncated) {
      // The parser had already clipped the body when it read it (max_body_chars applies there).
      view.body_omitted_reason = "per_message_limit";
    }
    budget -= shown.length;
    if (truncated) bodiesTruncated += 1;
    views.push(view);
  }

  const nextCursor = hasMore ? encodeCursor({ o: end, m: rootMessageId, t: total }) : null;
  const pageTruncated = hasMore || offset > 0;
  const bodyTruncated = bodiesTruncated > 0;

  return {
    message_id: rootMessageId,
    total_count: total,
    offset,
    returned_count: views.length,
    has_more: hasMore,
    next_cursor: nextCursor,
    page_truncated: pageTruncated,
    body_truncated: bodyTruncated,
    body_truncated_count: bodiesTruncated,
    truncated: pageTruncated || bodyTruncated,
    body_mode: request.bodyMode,
    messages: views
  };
}

/** Convenience for a fully loaded thread (used by tests and small threads). */
export function buildThreadPage(rootMessageId: string, messages: ParsedLoreMessage[], request: ThreadRequest): ThreadPage {
  const window = threadWindow(rootMessageId, request);
  const pageMessages = messages.slice(window.offset, window.offset + window.limit);
  return assembleThreadPage(rootMessageId, messages.length, window, pageMessages, request);
}
