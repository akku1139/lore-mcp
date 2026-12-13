/**
 * Message identity, shared by every path that reports messages.
 *
 * lore indexes a mail once per inbox it reached, so the same Message-ID can come back twice: once
 * from the relay that reposted it (B4 Relay posts as devnull+...@kernel.org and adds "via B4 Relay"
 * to the name) and once from the list with the author's own address. The thread reader takes the
 * first copy it sees; the search results used to keep both. Both now use the same key and the same
 * preference, so one mail is one entry wherever it is reported.
 */

/** B4 Relay posts as devnull+<escaped address>@kernel.org. */
const RELAY_EMAIL = /^devnull\+[^@]*@kernel\.org$/i;
/** ... and appends this to the display name. */
const RELAY_NAME = /\s+via\s+b4\s+relay$/i;

/**
 * The identity of a mail: its Message-ID without the angle brackets. Case is kept: Message-IDs are
 * compared as they are written, and the copies of one mail carry the same string.
 */
export function messageIdKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const key = value.trim().replace(/^<+/, "").replace(/>+$/, "").trim();
  return key.length > 0 ? key : null;
}

/** True when this entry is a relay's copy of a mail rather than the author's own posting. */
export function isRelayCopy(entry: { author: string; email: string }): boolean {
  return RELAY_EMAIL.test(entry.email) || RELAY_NAME.test(entry.author);
}

/**
 * Keep one entry per identity, preferring the copy that names the author. Entries without an
 * identity are always kept, and the order of first appearance is preserved.
 */
export function dedupeByIdentity<T>(
  items: T[],
  keyOf: (item: T) => string | null,
  prefer: (candidate: T, kept: T) => boolean
): { items: T[]; removed: number } {
  const at = new Map<string, number>();
  const kept: T[] = [];
  let removed = 0;
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) {
      kept.push(item);
      continue;
    }
    const existing = at.get(key);
    if (existing === undefined) {
      at.set(key, kept.length);
      kept.push(item);
      continue;
    }
    removed += 1;
    if (prefer(item, kept[existing]!)) kept[existing] = item;
  }
  return { items: kept, removed };
}
