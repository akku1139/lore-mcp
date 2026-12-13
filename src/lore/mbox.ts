const MBOX_SEPARATOR = "From mboxrd@z ";
/** An mbox envelope line, as public-inbox writes it ("From mboxrd@z Thu Jan  1 00:00:00 1970"). */
const MBOX_ENVELOPE_PREFIX = "From ";

function startsWithAscii(bytes: Uint8Array, start: number, end: number, value: string): boolean {
  if (end - start < value.length) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (bytes[start + i] !== value.charCodeAt(i)) return false;
  }
  return true;
}

function findHeaderBodyBoundary(bytes: Uint8Array): number {
  let lineStart = 0;
  for (let i = 0; i <= bytes.length; i += 1) {
    if (i !== bytes.length && bytes[i] !== 0x0a) continue;
    let lineEnd = i;
    if (lineEnd > lineStart && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;
    if (lineEnd === lineStart) return Math.min(i + 1, bytes.length);
    lineStart = i + 1;
  }
  return bytes.length;
}

export function splitMboxrd(mbox: Uint8Array): Uint8Array[] {
  const separators: Array<{ start: number; bodyStart: number }> = [];
  let lineStart = 0;

  for (let i = 0; i <= mbox.length; i += 1) {
    if (i !== mbox.length && mbox[i] !== 0x0a) continue;
    const lineEnd = i;
    if (startsWithAscii(mbox, lineStart, lineEnd, MBOX_SEPARATOR)) {
      separators.push({ start: lineStart, bodyStart: Math.min(i + 1, mbox.length) });
    }
    lineStart = i + 1;
  }

  if (separators.length === 0) return mbox.length > 0 ? [mbox] : [];

  const messages: Uint8Array[] = [];
  for (let i = 0; i < separators.length; i += 1) {
    const current = separators[i]!;
    const next = separators[i + 1];
    const end = next ? next.start : mbox.length;
    if (current.bodyStart < end) messages.push(mbox.subarray(current.bodyStart, end));
  }
  return messages;
}

/** Reverse mboxrd quoting in the body; headers are left byte-for-byte unchanged. */
export function unescapeMboxrd(message: Uint8Array): Uint8Array {
  const bodyStart = findHeaderBodyBoundary(message);
  const dropAt: number[] = [];
  let lineStart = bodyStart;

  for (let i = bodyStart; i <= message.length; i += 1) {
    if (i !== message.length && message[i] !== 0x0a) continue;
    const lineEnd = i;
    let firstNonQuote = lineStart;
    while (firstNonQuote < lineEnd && message[firstNonQuote] === 0x3e) firstNonQuote += 1;
    if (
      firstNonQuote > lineStart &&
      startsWithAscii(message, firstNonQuote, lineEnd, "From ")
    ) {
      dropAt.push(lineStart);
    }
    lineStart = i + 1;
  }

  if (dropAt.length === 0) return message;
  const output = new Uint8Array(message.length - dropAt.length);
  let inputOffset = 0;
  let outputOffset = 0;
  for (const dropOffset of dropAt) {
    const count = dropOffset - inputOffset;
    output.set(message.subarray(inputOffset, dropOffset), outputOffset);
    outputOffset += count;
    inputOffset = dropOffset + 1;
  }
  output.set(message.subarray(inputOffset), outputOffset);
  return output;
}

/**
 * Drop the mbox envelope line that public-inbox puts in front of every message it serves.
 *
 * PublicInbox::Mbox::msg_hdr() prefixes each message with
 * "From mboxrd@z Thu Jan  1 00:00:00 1970" (plus the message's own CRLF) for both endpoints this
 * server uses: /raw is an mbox of one message and t.mbox.gz is a whole mbox. Only the first line
 * can be an envelope — a header always starts with a field name and "From:" is not "From " — so a
 * message that has none is returned untouched. Mirrors PublicInbox::Eml::strip_from().
 */
export function stripMboxEnvelope(message: Uint8Array): Uint8Array {
  let start = 0;
  while (start < message.length && (message[start] === 0x0a || message[start] === 0x0d)) start += 1;
  let lineEnd = start;
  while (lineEnd < message.length && message[lineEnd] !== 0x0a) lineEnd += 1;
  if (!startsWithAscii(message, start, lineEnd, MBOX_ENVELOPE_PREFIX)) return message;
  return message.subarray(Math.min(lineEnd + 1, message.length));
}

/**
 * Turn one message of a lore response into the bytes of a plain RFC 5322 message: strip the mbox
 * envelope line and reverse the mboxrd ">From " quoting of the body. Every byte this server parses
 * goes through this function, so no call path can decode a message differently from another.
 */
export function normalizeMboxChunk(message: Uint8Array): Uint8Array {
  return unescapeMboxrd(stripMboxEnvelope(message));
}
