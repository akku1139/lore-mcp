import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseThreadMessage } from "../src/lore/email.ts";
import { splitMboxrd } from "../src/lore/mbox.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
}

/**
 * Same pipeline as loadThread(): starting from a saved t.mbox.gz fixture, split the mbox and hand
 * each chunk to the parser. The parser owns mboxrd decoding, so nothing is unescaped here.
 */
export async function threadFixture(name: string): Promise<ParsedLoreMessage[]> {
  const mbox = new Uint8Array(gunzipSync(fixture(name)));
  const out: ParsedLoreMessage[] = [];
  for (const chunk of splitMboxrd(mbox)) out.push(await parseThreadMessage(chunk));
  return out;
}
