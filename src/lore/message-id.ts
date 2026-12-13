import { LORE_ORIGIN } from "./limits.ts";
import { LoreError } from "./types.ts";

const LIST_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const CONTROL_RE = /[\u0000-\u0020\u007f]/;

/**
 * The longest Message-ID accepted (RFC 5322 caps a header line at 998 characters). The tools publish
 * the same bound in their input schema, so a caller is refused by the schema instead of being told
 * "Invalid Message-ID" by the layer below for an id the schema had just accepted.
 */
export const MAX_MESSAGE_ID_CHARS = 998;

export function validateListName(value: string): string {
  if (!LIST_RE.test(value)) {
    throw new LoreError("Invalid mailing-list name");
  }
  return value;
}

function validateMessageId(value: string): string {
  let messageId = value.trim();
  if (messageId.startsWith("<") && messageId.endsWith(">")) {
    messageId = messageId.slice(1, -1);
  }
  if (
    messageId.length === 0 ||
    messageId.length > MAX_MESSAGE_ID_CHARS ||
    CONTROL_RE.test(messageId) ||
    messageId.includes("<") ||
    messageId.includes(">")
  ) {
    throw new LoreError(
      `Invalid Message-ID: it must be 1-${MAX_MESSAGE_ID_CHARS} characters, without spaces, angle brackets or control characters`
    );
  }
  return messageId;
}

/** Accept a raw Message-ID or a URL hosted exactly on lore.kernel.org. */
export function normalizeMessageId(input: string): string {
  const value = input.trim();
  if (!value) throw new LoreError("Message-ID is required");

  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch (error) {
      throw new LoreError("Invalid lore URL", { cause: error });
    }
    if (
      url.protocol !== "https:" ||
      url.hostname !== "lore.kernel.org" ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== ""
    ) {
      throw new LoreError("Only https://lore.kernel.org URLs are accepted");
    }

    const segments = url.pathname.split("/").filter(Boolean);
    let encodedId: string | undefined;
    if (segments.length === 2 && segments[0] === "r") {
      encodedId = segments[1];
    } else if (segments.length >= 2 && segments.length <= 3) {
      validateListName(segments[0]!);
      // The third segment is a view of the same message: what this client requests (raw, t.mbox.gz,
      // t.atom) or what lore's own HTML views are (/T/) - a URL copied out of the browser must not
      // decide whether the Message-ID is usable. Anything else is a path we do not understand.
      if (segments.length === 3 && !["raw", "t.mbox.gz", "t.atom", "T", "t"].includes(segments[2]!)) {
        throw new LoreError("Unsupported lore URL path");
      }
      encodedId = segments[1];
    }
    if (!encodedId) throw new LoreError("Could not extract Message-ID from lore URL");

    let decodedId: string;
    try {
      decodedId = decodeURIComponent(encodedId);
    } catch (error) {
      throw new LoreError("Invalid percent-encoding in lore URL", { cause: error });
    }
    return validateMessageId(decodedId);
  }

  return validateMessageId(value);
}

export function loreMessageUrl(messageId: string, suffix: "raw" | "t.mbox.gz"): URL {
  const url = new URL(`/all/${encodeURIComponent(messageId)}/${suffix}`, LORE_ORIGIN);
  return url;
}
