import PostalMime from "postal-mime";
import { decodeHtmlEntities } from "./entities.ts";
import { messageIdKey } from "./identity.ts";
import { MAX_MESSAGE_BODY_CHARS, MAX_RAW_CHARS } from "./limits.ts";
import { normalizeMboxChunk } from "./mbox.ts";
import type { BodyDecoding, ParsedLoreMessage } from "./types.ts";

interface AddressLike {
  name?: string;
  address?: string;
  group?: AddressLike[];
}

/**
 * Parse one address header value with the MIME parser, the way an RFC 5322 field is read: quoted
 * display names with escapes, comments, encoded words and bare addresses all have to survive, and a
 * hand-written pattern got them wrong (a quoted name carrying a quote was returned as the address).
 * Returns null when the field holds no single address, so the caller falls back instead of
 * inventing one.
 */
async function parseAddressHeader(value: string | null): Promise<{ name: string; address: string } | null> {
  if (!value) return null;
  // The value came out of a header, so it may still be folded; never inject a line into the probe.
  const unfolded = value.replace(/\r?\n[ \t]*/g, " ").trim();
  if (!unfolded) return null;
  try {
    const probe = await PostalMime.parse(`From: ${unfolded}\r\n\r\n`, { attachmentEncoding: "arraybuffer" });
    const from = probe.from as AddressLike | undefined;
    const address = from?.address?.trim();
    return address ? { name: from?.name?.trim() ?? "", address } : null;
  } catch {
    return null;
  }
}

function addressValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return value ?? null;
  const address = value as AddressLike;
  if (Array.isArray(address.group)) {
    return { name: address.name ?? "", group: address.group.map((item) => ({ name: item.name ?? "", address: item.address ?? "" })) };
  }
  return { name: address.name ?? "", address: address.address ?? "" };
}

function plainTextFromHtml(html: string): string {
  return decodeHtmlEntities(html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " "))
    .replace(/[\t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

function clip(value: string, maximum: number): { value: string; truncated: boolean } {
  return value.length > maximum
    ? { value: value.slice(0, maximum), truncated: true }
    : { value, truncated: false };
}

/**
 * True when a body is a bare Base64 blob: every non-empty line is Base64 alphabet only, and the
 * text is long enough that ordinary prose would not match. Such bodies appear when a sender's
 * client forgot to declare Content-Transfer-Encoding.
 */
export function looksLikeBareBase64(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const compact = lines.join("");
  if (compact.length < 64) return false;
  return lines.every((line) => /^[A-Za-z0-9+/]+=*$/.test(line));
}

/** Decode a bare Base64 body as UTF-8. Returns null unless the result is clean text. */
export function decodeBareBase64(text: string): string | null {
  const compact = text.replace(/\s+/g, "");
  if (compact.length % 4 !== 0) return null;
  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // Reject binary-looking output: control characters other than tab / newline / CR.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(decoded)) return null;
  return decoded;
}

type RawHeader = { key: string; originalKey?: string; value: string };

function headerValue(headers: RawHeader[], name: string): string | null {
  const wanted = name.toLowerCase();
  const found = headers.find((header) => header.key.toLowerCase() === wanted);
  return found ? found.value : null;
}

function charsetOf(contentType: string | null): string | null {
  if (!contentType) return null;
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return match ? match[1]!.toLowerCase() : null;
}

/** How much of a message is read when the MIME parser rejected it. */
const RECOVERY_HEADER_BYTES = 64 * 1024;

/**
 * The Message-ID of a message, read from its header block without parsing the MIME. One mail can be
 * archived once per inbox it reached, so a thread mbox holds the same message several times and the
 * id is what tells them apart.
 */
export function firstMessageId(bytes: Uint8Array): string | null {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, RECOVERY_HEADER_BYTES));
  const end = head.search(/\r?\n\r?\n/);
  const headerText = end >= 0 ? head.slice(0, end) : head;
  return /^message-id:[ \t]*([^\r\n]+)/im.exec(headerText)?.[1]?.trim() ?? null;
}

/** The Subject header, read from the header block without parsing the message. */
export function firstSubject(bytes: Uint8Array): string | null {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, RECOVERY_HEADER_BYTES));
  const end = head.search(/\r?\n\r?\n/);
  const headerText = end >= 0 ? head.slice(0, end) : head;
  const match = /^subject:[ \t]*([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(headerText);
  return match ? match[1]!.replace(/\r?\n[ \t]+/g, " ").trim() : null;
}

export interface RecoveredHeaders {
  message_id: string | null;
  subject: string | null;
  in_reply_to: string | null;
  /** The chain a patch series is resolved through, so it has to survive a parse failure too. */
  references: string | null;
  date: string | null;
}

/**
 * Best-effort headers from bytes the MIME parser rejected. A message that cannot be parsed still has
 * to be identifiable: without its Message-ID it drops out of the thread, of series / status and of
 * the summary, so the failure looks like a missing message instead of a broken one.
 *
 * Only the header block (up to the first empty line, capped) is read, and only the fields needed to
 * place the message in a thread. Values are unfolded; no decoding of encoded words is attempted.
 */
export function recoverHeaderFields(bytes: Uint8Array): RecoveredHeaders {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, RECOVERY_HEADER_BYTES));
  const end = head.search(/\r?\n\r?\n/);
  const headerText = end >= 0 ? head.slice(0, end) : head;
  const value = (name: string): string | null => {
    const match = new RegExp(`^${name}:[ \\t]*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, "im").exec(headerText);
    if (!match) return null;
    const unfolded = match[1]!.replace(/\r?\n[ \t]+/g, " ").trim();
    return unfolded === "" ? null : unfolded;
  };
  return {
    // Same convention as a parsed message: identity fields are bare, so a recovered record and a
    // parsed one describe the same mail the same way.
    message_id: messageIdKey(value("message-id")),
    subject: value("subject"),
    in_reply_to: messageIdKey(value("in-reply-to")),
    references: value("references"),
    date: value("date")
  };
}

export interface ParseOptions {
  fallbackMessageId?: string | undefined;
  bodyLimit?: number;
  includeRaw?: boolean;
}

/**
 * Parse one message of a lore response.
 *
 * Both lorem endpoints serve mboxrd: /raw is an mbox of one message and /t.mbox.gz is a whole mbox
 * (see PublicInbox::Mbox). Normalizing here — envelope line off, body quoting reversed — means
 * every caller gets the same bytes for the same message, and a new call path cannot forget it the
 * way lore_get_message did.
 */
export async function parseLoreMessage(rawBytes: Uint8Array, options: ParseOptions = {}): Promise<ParsedLoreMessage> {
  const bytes = normalizeMboxChunk(rawBytes);
  const email = await PostalMime.parse(bytes, {
    maxNestingDepth: 32,
    maxHeadersSize: 256 * 1024,
    maxPartCount: 1_000,
    maxRfc822NestingDepth: 3,
    maxForwardedAddresses: 1_000,
    attachmentEncoding: "arraybuffer"
  });

  const headers = (email.headers ?? []) as RawHeader[];
  const contentType = headerValue(headers, "content-type");
  const transferEncoding = headerValue(headers, "content-transfer-encoding");

  // postal-mime already decodes declared Base64 / Quoted-Printable parts and prefers text/plain.
  let body = email.text ?? (email.html ? plainTextFromHtml(email.html) : "");
  let bodyDecoding: BodyDecoding = "as-is";
  let bodyUndecodable = false;
  let bodyNote: string | null = null;

  if (looksLikeBareBase64(body)) {
    // Base64 with no declared Content-Transfer-Encoding. Never return it as prose.
    const decoded = decodeBareBase64(body);
    if (decoded !== null) {
      body = decoded;
      bodyDecoding = "base64-heuristic";
      bodyNote = "Body was Base64 text without a Content-Transfer-Encoding header; decoded heuristically.";
    } else {
      body = "";
      bodyDecoding = "undecodable";
      bodyUndecodable = true;
      bodyNote = "Body looks Base64-encoded but could not be decoded as UTF-8 text; the body is withheld.";
    }
  }

  const bodyResult = clip(body, options.bodyLimit ?? MAX_MESSAGE_BODY_CHARS);
  const output: ParsedLoreMessage = {
    // Identity fields are bare, like every other tool's: "<abc@x>" and "abc@x" are the same mail and
    // must join. The `headers` array below keeps the raw header value, so nothing is lost.
    message_id: messageIdKey(email.messageId) ?? messageIdKey(options.fallbackMessageId) ?? null,
    subject: email.subject ?? null,
    from: addressValue(email.from),
    // When a relay reposted the mail (B4 Relay, some list software), From is the relay and the real
    // author is here. b4 itself reads this header for the same reason.
    original_from: await parseAddressHeader(headerValue(headers, "x-original-from")),
    sender: headerValue(headers, "sender"),
    to: (email.to ?? []).map(addressValue),
    cc: (email.cc ?? []).map(addressValue),
    date: email.date ?? null,
    in_reply_to: messageIdKey(email.inReplyTo),
    references: email.references ?? null,
    mailing_list: headerValue(headers, "list-id"),
    headers: headers.map((header) => ({
      name: header.originalKey || header.key,
      value: header.value
    })),
    content_type: contentType,
    transfer_encoding: transferEncoding,
    charset: charsetOf(contentType),
    body_decoding: bodyDecoding,
    body_undecodable: bodyUndecodable,
    body_note: bodyNote,
    body: bodyResult.value,
    body_truncated: bodyResult.truncated,
    attachments: (email.attachments ?? []).map((attachment) => ({
      filename: attachment.filename ?? null,
      mime_type: attachment.mimeType,
      disposition: attachment.disposition ?? null,
      content_id: attachment.contentId ?? null,
      size: typeof attachment.content === "string"
        ? attachment.content.length
        : attachment.content.byteLength
    }))
  };

  if (options.includeRaw) {
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const rawResult = clip(raw, MAX_RAW_CHARS);
    output.raw = rawResult.value;
    output.raw_truncated = rawResult.truncated;
  }
  return output;
}

export async function parseThreadMessage(bytes: Uint8Array, fallbackMessageId?: string): Promise<ParsedLoreMessage> {
  return parseLoreMessage(bytes, {
    fallbackMessageId,
    bodyLimit: MAX_MESSAGE_BODY_CHARS,
    includeRaw: false
  });
}
