/**
 * HTML entity decoding, for the one place a mail's *HTML source* reaches us (an Atom entry of type
 * "html", a multipart/alternative HTML part). Decode in a single pass: decoding `&amp;` first and the
 * rest afterwards turns the literal text `&lt;` (which is what `&amp;lt;` means) into `<`, corrupting
 * any mail that quotes HTML or XML.
 */

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'"
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith("#")) {
      const hex = name[1] === "x" || name[1] === "X";
      const codePoint = hex ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  });
}
