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
 * The identity of a mail: the Message-ID token, the same one `normalizeMid()` reads from a header.
 * A header value can carry comments around the token ("<id@host> (Someone's message of ...)"), and
 * two copies of one mail must produce the same key, so the token is extracted rather than the whole
 * value being stripped of angle brackets. Case is kept: the copies carry the same string.
 */
export function messageIdKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const token = /<([^<>\s]+@[^<>\s]+)>/.exec(value)?.[1]
    ?? /([^\s<>()"',;]+@[^\s<>()"',;]+)/.exec(value)?.[1]
    ?? value.trim().replace(/^<|>$/g, "").trim();
  return token.length > 0 ? token : null;
}

/** True when this entry is a relay's copy of a mail rather than the author's own posting. */
export function isRelayCopy(entry: { author: string; email: string }): boolean {
  return RELAY_EMAIL.test(entry.email) || RELAY_NAME.test(entry.author);
}
