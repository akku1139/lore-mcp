import type { SubjectGroup } from "./group.ts";

export interface LoreSearchItem {
  subject: string;
  author: string;
  email: string;
  updated: string;
  link: string;
  id: string;
  message_id: string;
  snippet: string;
  /** True when this entry is a relay's copy of the mail, so email is the relay's address. */
  relay?: boolean;
}

export interface LoreSearchResult {
  list: string;
  query: string;
  offset: number;
  limit: number;
  /**
   * What the feed's OpenSearch totalResults reports for the query. lore's search Atom normally carries
   * no total at all (both real fixtures of it have none), so this is null in practice; it is filled
   * when a feed does declare one. It would count lore's entries, so a mail archived by two lists would
   * count twice here while `count` (and the items) hold it once.
   */
  total: number | null;
  count: number;
  has_more: boolean;
  next_offset: number | null;
  /**
   * Entries dropped because another copy of the same Message-ID was already in the page. lore indexes
   * a mail once per inbox it reached, so the same mail can be listed twice.
   */
  duplicates_removed: number;
  items: LoreSearchItem[];
  /** Present only when group_by_subject was requested. */
  groups?: SubjectGroup[];
  /** How `groups` was derived, in words the caller can quote back to a user. */
  grouping?: string;
}

/** How the returned body was produced. */
export type BodyDecoding = "as-is" | "base64-heuristic" | "undecodable";

export interface ParsedLoreMessage {
  message_id: string | null;
  subject: string | null;
  /** Original author (From). For B4 / list relays this may differ from the patch author. */
  from: unknown;
  /** The author a relay moved out of From ("X-Original-From"), when the header is present. */
  original_from?: unknown;
  /** Raw Sender header; relays such as B4 set it to the mailing-list relay address. */
  sender: string | null;
  to: unknown[];
  cc: unknown[];
  date: string | null;
  in_reply_to: string | null;
  references: string | null;
  mailing_list: string | null;
  headers: Array<{ name: string; value: string }>;
  content_type: string | null;
  transfer_encoding: string | null;
  charset: string | null;
  body_decoding: BodyDecoding;
  body_undecodable: boolean;
  body_note: string | null;
  /**
   * Present only when the MIME parser rejected the message. The fields above are then filled from a
   * header scan (see recoverHeaderFields) so the message keeps its identity in a thread.
   */
  parse_error?: string;
  body: string;
  body_truncated: boolean;
  attachments: Array<{
    filename: string | null;
    mime_type: string;
    disposition: string | null;
    content_id: string | null;
    size: number;
  }>;
  raw?: string;
  raw_truncated?: boolean;
}

/**
 * Error categories returned to the LLM so it can choose the next step:
 * - invalid_input / invalid_cursor: change the arguments
 * - not_found: check the Message-ID or list
 * - response_too_large: narrow the query or use a smaller page
 * - rate_limited / upstream_unavailable / timeout / network: may succeed on retry
 * - upstream_blocked: bot protection; retrying the same request will not help
 */
export type LoreErrorKind =
  | "invalid_input"
  | "invalid_cursor"
  | "not_found"
  | "response_too_large"
  | "rate_limited"
  | "upstream_unavailable"
  | "upstream_blocked"
  | "timeout"
  | "network"
  | "parse_failed";

const RETRYABLE: ReadonlySet<LoreErrorKind> = new Set<LoreErrorKind>([
  "rate_limited",
  "upstream_unavailable",
  "timeout",
  "network"
]);

export class LoreError extends Error {
  readonly kind: LoreErrorKind;
  readonly retryable: boolean;

  constructor(message: string, options?: ErrorOptions & { kind?: LoreErrorKind }) {
    super(message, options);
    this.name = "LoreError";
    this.kind = options?.kind ?? "invalid_input";
    this.retryable = RETRYABLE.has(this.kind);
  }
}
