import PostalMime from "postal-mime";
import { MAX_MESSAGE_BODY_CHARS, MAX_RAW_CHARS, MAX_THREAD_BODY_CHARS } from "./limits";
import type { ParsedLoreMessage } from "./types";

interface AddressLike {
  name?: string;
  address?: string;
  group?: AddressLike[];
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
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[\t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

function clip(value: string, maximum: number): { value: string; truncated: boolean } {
  return value.length > maximum
    ? { value: value.slice(0, maximum), truncated: true }
    : { value, truncated: false };
}

export async function parseLoreMessage(
  bytes: Uint8Array,
  options: { fallbackMessageId?: string | undefined; bodyLimit?: number; includeRaw?: boolean } = {}
): Promise<ParsedLoreMessage> {
  const email = await PostalMime.parse(bytes, {
    maxNestingDepth: 32,
    maxHeadersSize: 256 * 1024,
    maxPartCount: 1_000,
    maxRfc822NestingDepth: 3,
    maxForwardedAddresses: 1_000,
    attachmentEncoding: "arraybuffer"
  });

  const body = email.text ?? (email.html ? plainTextFromHtml(email.html) : "");
  const bodyResult = clip(body, options.bodyLimit ?? MAX_MESSAGE_BODY_CHARS);
  const output: ParsedLoreMessage = {
    message_id: email.messageId || options.fallbackMessageId || null,
    subject: email.subject ?? null,
    from: addressValue(email.from),
    to: (email.to ?? []).map(addressValue),
    cc: (email.cc ?? []).map(addressValue),
    date: email.date ?? null,
    in_reply_to: email.inReplyTo ?? null,
    references: email.references ?? null,
    headers: (email.headers ?? []).map((header) => ({
      name: header.originalKey || header.key,
      value: header.value
    })),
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

export async function parseThreadMessage(
  bytes: Uint8Array,
  fallbackMessageId?: string
): Promise<ParsedLoreMessage> {
  return parseLoreMessage(bytes, {
    fallbackMessageId,
    bodyLimit: MAX_THREAD_BODY_CHARS,
    includeRaw: false
  });
}
