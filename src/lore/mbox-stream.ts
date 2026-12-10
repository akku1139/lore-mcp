import { LoreError } from "./types";

const SEPARATOR = new TextEncoder().encode("From mboxrd@z ");
const NEWLINE = 0x0a;

export interface MboxMessage {
  /** Zero-based position in archive order. */
  index: number;
  /** Message bytes after the separator line, as splitMboxrd() would return them. */
  bytes: Uint8Array;
}

function startsWithSeparator(line: Uint8Array): boolean {
  if (line.length < SEPARATOR.length) return false;
  for (let i = 0; i < SEPARATOR.length; i += 1) {
    if (line[i] !== SEPARATOR[i]) return false;
  }
  return true;
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Incremental mbox splitter. Feed decompressed bytes in any chunking; complete messages are
 * queued in `ready`. Equivalent to splitMboxrd() on the whole input: empty messages are skipped
 * and indices count only non-empty messages.
 */
export class MboxScanner {
  readonly ready: MboxMessage[] = [];
  private carry = new Uint8Array(0);
  private pieces: Uint8Array[] = [];
  private pieceBytes = 0;
  private inMessage = false;
  private emitted = 0;
  private sawAnySeparator = false;
  private sawBytes = false;

  feed(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.sawBytes = true;
    const data = this.carry.byteLength > 0 ? concat([this.carry, chunk], this.carry.byteLength + chunk.byteLength) : chunk;
    this.carry = new Uint8Array(0);
    let start = 0;
    for (let i = 0; i < data.byteLength; i += 1) {
      if (data[i] === NEWLINE) {
        this.line(data.subarray(start, i + 1));
        start = i + 1;
      }
    }
    if (start < data.byteLength) this.carry = data.slice(start);
  }

  /** Call once after the last chunk. */
  end(): void {
    if (this.carry.byteLength > 0) this.line(this.carry);
    this.carry = new Uint8Array(0);
    this.finishMessage();
    if (this.sawBytes && !this.sawAnySeparator) {
      throw new LoreError("lore thread: mbox has no message separators", { kind: "parse_failed" });
    }
  }

  /** Number of messages seen so far (including those still in `ready`). */
  get count(): number {
    return this.emitted;
  }

  private line(line: Uint8Array): void {
    if (startsWithSeparator(line)) {
      this.finishMessage();
      this.sawAnySeparator = true;
      this.inMessage = true;
      return;
    }
    if (!this.inMessage) return;
    this.pieces.push(line);
    this.pieceBytes += line.byteLength;
  }

  private finishMessage(): void {
    if (this.inMessage && this.pieceBytes > 0) {
      this.ready.push({ index: this.emitted, bytes: concat(this.pieces, this.pieceBytes) });
      this.emitted += 1;
    }
    this.pieces = [];
    this.pieceBytes = 0;
  }
}

/**
 * Async iterator over the messages of a decompressed mbox stream. Only one message's bytes
 * are alive at a time (plus the chunk being scanned).
 */
export async function* iterateMboxStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): AsyncGenerator<MboxMessage, number, void> {
  const scanner = new MboxScanner();
  const reader = stream.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new LoreError(
          `lore thread: decompressed mbox exceeds ${maxBytes} bytes; the thread is too large for one request`,
          { kind: "response_too_large" }
        );
      }
      scanner.feed(value);
      while (scanner.ready.length > 0) yield scanner.ready.shift()!;
    }
    scanner.end();
    while (scanner.ready.length > 0) yield scanner.ready.shift()!;
  } finally {
    try { await reader.cancel(); } catch { /* best-effort */ }
  }
  return scanner.count;
}
