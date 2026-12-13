import type { LoreSearchItem } from "./types.ts";
import { decodeHtmlEntities } from "./entities.ts";
import { normalizeMessageId } from "./message-id.ts";
import { parseXml, xmlArray, xmlAttribute, xmlChild, xmlString } from "./xml.ts";

export interface AtomFeed {
  total: number | null;
  items: LoreSearchItem[];
}

/**
 * The text of an Atom entry, with markup removed.
 *
 * Entities are decoded only for `type="html"`, which is the mail's HTML *source* (escaped once for
 * XML, so its own `&amp;` entities are still there). Every other type is text after `xmlString()`
 * decoded the XML layer: decoding a second time turned the literal text `&lt;b&gt;` into markup, so a
 * search snippet disagreed with the body `lore_get_message` returns for the same mail.
 */
function atomText(value: string, isHtmlSource: boolean): string {
  const text = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  return (isHtmlSource ? decodeHtmlEntities(text) : text)
    .replace(/[\t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function bestLink(entry: unknown): string {
  const links = xmlArray(xmlChild(entry, "link"));
  for (const link of links) {
    const href = xmlAttribute(link, "href");
    const rel = xmlAttribute(link, "rel");
    if (href && (!rel || rel === "alternate")) return href;
  }
  return xmlAttribute(links[0], "href");
}

function parseAuthor(entry: unknown): { name: string; email: string } {
  const author = xmlChild(entry, "author");
  return {
    name: xmlString(xmlChild(author, "name")),
    email: xmlString(xmlChild(author, "email"))
  };
}

function parseEntry(entry: unknown): LoreSearchItem {
  const subject = xmlString(xmlChild(entry, "title"));
  const id = xmlString(xmlChild(entry, "id"));
  const link = bestLink(entry);
  const author = parseAuthor(entry);
  const updated = xmlString(xmlChild(entry, "updated"));
  const contentNode = xmlChild(entry, "content");
  const content = xmlString(contentNode) || xmlString(xmlChild(entry, "summary"));
  // "html" carries the mail's escaped HTML source; "xhtml" carries elements already parsed at the
  // XML level, whose text needs no second decode.
  const htmlSource = /^(?:text\/)?html$/i.test(xmlAttribute(contentNode, "type").trim());

  let messageId = "";
  for (const candidate of [link, id]) {
    if (!candidate) continue;
    try {
      messageId = normalizeMessageId(candidate);
      break;
    } catch {
      // Atom IDs are not guaranteed to be Message-IDs; try the alternate field.
    }
  }

  return {
    subject,
    author: author.name || author.email,
    email: author.email,
    updated,
    link,
    id,
    message_id: messageId,
    snippet: atomText(content, htmlSource).slice(0, 2_000)
  };
}

export function parseAtomFeed(xml: string): AtomFeed {
  const document = parseXml(xml);
  const feed = xmlChild(document, "feed");
  if (!feed) throw new Error("The upstream response is not an Atom feed");

  const totalValue = xmlString(xmlChild(feed, "totalResults"));
  const totalParsed = totalValue ? Number.parseInt(totalValue, 10) : Number.NaN;
  const entries = xmlArray(xmlChild(feed, "entry"));

  return {
    total: Number.isSafeInteger(totalParsed) && totalParsed >= 0 ? totalParsed : null,
    items: entries.map(parseEntry)
  };
}

/** Raw (still HTML-escaped) characters kept from each entry's <content>; enough for a ~2000-char snippet. */
export const ATOM_SNIPPET_RAW_CHARS = 8_000;

const CONTENT_OPEN = "<content";
const CONTENT_CLOSE = "</content>";
const ENTRY_CLOSE = "</entry>";

/**
 * Incrementally reduces an Atom feed while it streams in:
 * - keeps the feed header and entry metadata as-is,
 * - keeps only the first ATOM_SNIPPET_RAW_CHARS of each <content> (lore puts the whole mail there),
 * - stops right after the `maxEntries`-th entry, so the rest of the response is never read.
 * The result is a well-formed feed containing at most `maxEntries` entries.
 */
export class AtomReducer {
  private out = "";
  private pending = "";
  private inContent = false;
  private contentBuf = "";
  private contentFlushed = false;
  private entriesSeen = 0;
  private finished = false;
  readonly maxEntries: number;
  private readonly snippetRawChars: number;

  constructor(maxEntries: number, snippetRawChars = ATOM_SNIPPET_RAW_CHARS) {
    this.maxEntries = maxEntries;
    this.snippetRawChars = snippetRawChars;
  }

  /** Feed decoded text. Returns true once `maxEntries` entries have been collected. */
  push(text: string): boolean {
    if (this.finished) return true;
    this.pending += text;
    while (!this.finished) {
      if (!this.inContent) {
        const start = this.pending.indexOf(CONTENT_OPEN);
        if (start === -1) {
          // Keep a tail in case the opening tag is split across chunks.
          const keep = Math.min(this.pending.length, CONTENT_OPEN.length - 1);
          this.emit(this.pending.slice(0, this.pending.length - keep));
          this.pending = this.pending.slice(this.pending.length - keep);
          break;
        }
        const gt = this.pending.indexOf(">", start);
        if (gt === -1) {
          this.emit(this.pending.slice(0, start));
          this.pending = this.pending.slice(start);
          break;
        }
        this.emit(this.pending.slice(0, gt + 1));
        this.pending = this.pending.slice(gt + 1);
        this.inContent = true;
        this.contentBuf = "";
        this.contentFlushed = false;
      } else {
        const end = this.pending.indexOf(CONTENT_CLOSE);
        const payloadEnd = end === -1 ? this.pending.length - (CONTENT_CLOSE.length - 1) : end;
        if (payloadEnd > 0) {
          const payload = this.pending.slice(0, payloadEnd);
          this.pending = this.pending.slice(payloadEnd);
          if (!this.contentFlushed) {
            const room = this.snippetRawChars - this.contentBuf.length;
            if (room > 0) this.contentBuf += payload.slice(0, room);
            if (this.contentBuf.length >= this.snippetRawChars) this.flushContent();
          }
        }
        if (end === -1) break;
        if (!this.contentFlushed) this.flushContent();
        this.emit(CONTENT_CLOSE);
        this.pending = this.pending.slice(CONTENT_CLOSE.length);
        this.inContent = false;
      }
    }
    return this.finished;
  }

  /**
   * Replace the kept part of a <content> with plain text: XHTML mail bodies contain nested
   * elements, and cutting them mid-element would leave malformed XML that swallows later entries.
   */
  private flushContent(): void {
    let text = this.contentBuf;
    const lastOpen = text.lastIndexOf("<");
    if (lastOpen > text.lastIndexOf(">")) text = text.slice(0, lastOpen);
    text = text.replace(/<[^>]*>/g, "");
    const amp = text.lastIndexOf("&");
    if (amp !== -1 && text.indexOf(";", amp) === -1) text = text.slice(0, amp);
    this.emit(text);
    this.contentBuf = "";
    this.contentFlushed = true;
  }

  private emit(text: string): void {
    let pos = 0;
    while (!this.finished) {
      const i = text.indexOf(ENTRY_CLOSE, pos);
      if (i === -1) break;
      this.entriesSeen += 1;
      pos = i + ENTRY_CLOSE.length;
      if (this.entriesSeen === this.maxEntries) {
        this.out += text.slice(0, pos);
        this.finished = true;
        return;
      }
    }
    if (!this.finished) this.out += text;
  }

  /** Reduced XML. Call after the stream ended or push() returned true. */
  finish(): string {
    if (this.finished) return `${this.out}</feed>`;
    return this.out + this.pending;
  }

  get entries(): number {
    return this.entriesSeen;
  }
}

/** Synchronous helper (used by tests and small in-memory bodies). */
export function reduceAtomXml(xml: string, maxEntries: number, snippetRawChars = ATOM_SNIPPET_RAW_CHARS): string {
  const reducer = new AtomReducer(maxEntries, snippetRawChars);
  reducer.push(xml);
  return reducer.finish();
}
