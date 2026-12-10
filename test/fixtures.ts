import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseThreadMessage } from "../src/lore/email";
import { splitMboxrd, unescapeMboxrd } from "../src/lore/mbox";
import type { ParsedLoreMessage } from "../src/lore/types";

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
}

/** Same pipeline as loadThread(), starting from a saved t.mbox.gz fixture. */
export async function threadFixture(name: string): Promise<ParsedLoreMessage[]> {
  const mbox = new Uint8Array(gunzipSync(fixture(name)));
  const out: ParsedLoreMessage[] = [];
  for (const chunk of splitMboxrd(mbox)) out.push(await parseThreadMessage(unescapeMboxrd(chunk)));
  return out;
}
