import type { LoreSearchItem } from "./types";
import { normalizeMessageId } from "./message-id";
import { parseXml, xmlArray, xmlAttribute, xmlChild, xmlString } from "./xml";

export interface AtomFeed {
  total: number | null;
  items: LoreSearchItem[];
}

function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (entity, n: string) => {
      const codePoint = Number(n);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    })
    .replace(/&#x([\da-f]+);/gi, (entity, n: string) => {
      const codePoint = Number.parseInt(n, 16);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    })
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
  const content = xmlString(xmlChild(entry, "content")) || xmlString(xmlChild(entry, "summary"));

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
    snippet: htmlToText(content).slice(0, 2_000)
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
