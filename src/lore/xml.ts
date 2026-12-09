import { XMLParser } from "fast-xml-parser";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
  processEntities: false
});

type XmlRecord = Record<string, unknown>;

export function parseXml(xml: string): XmlRecord {
  const parsed: unknown = parser.parse(xml);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid XML document");
  }
  return parsed as XmlRecord;
}

export function xmlString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return decodeXmlEntities(String(value));
  }
  if (Array.isArray(value)) return value.map(xmlString).join("\n");
  if (typeof value === "object") {
    const record = value as XmlRecord;
    if ("#text" in record) return xmlString(record["#text"]);
    if ("__cdata" in record) return xmlString(record.__cdata);
  }
  return "";
}

export function xmlChild(parent: unknown, key: string): unknown {
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return undefined;
  const record = parent as XmlRecord;
  if (key in record) return record[key];
  const qualifiedKey = Object.keys(record).find((candidate) => candidate.endsWith(`:${key}`));
  return qualifiedKey ? record[qualifiedKey] : undefined;
}

export function xmlArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function xmlAttribute(value: unknown, name: string): string {
  return xmlString(xmlChild(value, `@_${name}`));
}

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/gi, (entity, key: string) => {
    const normalized = key.toLowerCase();
    if (normalized === "amp") return "&";
    if (normalized === "lt") return "<";
    if (normalized === "gt") return ">";
    if (normalized === "quot") return '"';
    if (normalized === "apos") return "'";
    if (normalized.startsWith("#x")) {
      const codePoint = Number.parseInt(normalized.slice(2), 16);
      return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    }
    if (normalized.startsWith("#")) {
      const codePoint = Number.parseInt(normalized.slice(1), 10);
      return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    }
    return entity;
  });
}
