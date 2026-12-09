const MBOX_SEPARATOR = "From mboxrd@z ";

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
