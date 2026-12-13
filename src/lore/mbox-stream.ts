import { MAX_RAW_BYTES } from "./limits.ts";
import { LoreError } from "./types.ts";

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
 *
 * Bytes are copied once: an incomplete line is kept as a list of the chunks it arrived in, and is
 * only concatenated when its newline shows up. Concatenating the carry on every feed would copy
 * the same bytes over and over for a message with a very long unwrapped line (a body sent as one
 * line of Base64), which is quadratic in the line length.
 */
export class MboxScanner {
  readonly ready: MboxMessage[] = [];
  /** Pieces of the line that has not ended yet, in order. */
  private carry: Uint8Array[] = [];
  private carryBytes = 0;
  private pieces: Uint8Array[] = [];
  private pieceBytes = 0;
  private inMessage = false;
  private emitted = 0;
  private sawAnySeparator = false;
  private sawBytes = false;
  private readonly maxMessageBytes: number;

  constructor(options: { maxMessageBytes?: number } = {}) {
    // One message is assembled in memory, so it gets the same bound as a single fetched message.
    this.maxMessageBytes = options.maxMessageBytes ?? MAX_RAW_BYTES;
  }

  feed(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.sawBytes = true;
    let start = 0;
    for (let i = 0; i < chunk.byteLength; i += 1) {
      if (chunk[i] === NEWLINE) {
        this.line(this.completeLine(chunk.subarray(start, i + 1)));
        start = i + 1;
      }
    }
    if (start < chunk.byteLength) {
      const rest = chunk.subarray(start);
      this.carry.push(rest);
      this.carryBytes += rest.byteLength;
      this.checkMessageBytes();
    }
  }

  /** Call once after the last chunk. */
  end(): void {
    if (this.carryBytes > 0) this.line(this.completeLine(new Uint8Array(0)));
    this.carry = [];
    this.carryBytes = 0;
    this.finishMessage();
    if (this.sawBytes && !this.sawAnySeparator) {
      throw new LoreError("lore thread: mbox has no message separators", { kind: "parse_failed" });
    }
  }

  /** Number of messages seen so far (including those still in `ready`). */
  get count(): number {
    return this.emitted;
  }

  /** Join the pending pieces with the last piece of a line, once that line has ended. */
  private completeLine(segment: Uint8Array): Uint8Array {
    if (this.carryBytes === 0) return segment;
    const parts = this.carry;
    const total = this.carryBytes + segment.byteLength;
    this.carry = [];
    this.carryBytes = 0;
    parts.push(segment);
    return concat(parts, total);
  }

  /**
   * Bound one message while it is still being assembled. The stream limit alone is not enough: a
   * single huge message is held in memory before any byte limit on the page could reject it, and
   * the message size is not known until it has been read.
   */
  private checkMessageBytes(): void {
    if (!this.inMessage) return;
    // The bytes of an unfinished separator line still count against the message before it. That is
    // a few dozen bytes on a 16 MiB bound, and it errs towards rejecting early rather than late.
    if (this.pieceBytes + this.carryBytes > this.maxMessageBytes) {
      throw new LoreError(
        `lore thread: one message exceeds ${this.maxMessageBytes} bytes and cannot be returned in full`,
        { kind: "response_too_large" }
      );
    }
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
    this.checkMessageBytes();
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
 * are alive at a time (plus the chunk being scanned). `maxBytes` bounds the whole stream,
 * `maxMessageBytes` bounds a single message while it is being assembled.
 */
export async function* iterateMboxStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options: { maxMessageBytes?: number } = {}
): AsyncGenerator<MboxMessage, number, void> {
  const scanner = new MboxScanner(options);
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
