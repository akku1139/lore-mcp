import { LoreError } from "./types.ts";

/**
 * Structured filters mapped to public-inbox Xapian prefixes (verified against real data):
 *   from    -> f:   (From)
 *   to      -> t:   (To)
 *   cc      -> c:   (Cc; public-inbox indexes Cc as XCC and it returns Cc matches only)
 *   subject -> s:
 *   after / before -> d:YYYYMMDD..YYYYMMDD (explicit range; inclusive days)
 * Free-form `query` is passed through unchanged, so Xapian syntax keeps working.
 */
export interface SearchFilters {
  query?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cc?: string | undefined;
  subject?: string | undefined;
  after?: string | undefined;
  before?: string | undefined;
}

const EMAIL_RE = /^[^\s"<>@]+@[^\s"<>@]+\.[^\s"<>@]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Open-ended bounds for a half-specified date range. */
const DATE_MIN = "1970-01-01";
const DATE_MAX = "2099-12-31";

function quote(value: string): string {
  return `"${value.replace(/"/g, "")}"`;
}

function validateDate(value: string, name: string): string {
  const match = DATE_RE.exec(value);
  if (!match) throw new LoreError(`${name} must be a date in YYYY-MM-DD form, got "${value}"`, { kind: "invalid_input" });
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new LoreError(`${name} is not a valid calendar date: "${value}"`, { kind: "invalid_input" });
  }
  return value;
}

function validateEmail(value: string, name: string): string {
  const trimmed = value.trim();
  if (!EMAIL_RE.test(trimmed)) {
    throw new LoreError(`${name} must be an email address, got "${value}"`, { kind: "invalid_input" });
  }
  return trimmed;
}

/** Build the `q` value. Throws invalid_input for malformed filters. */
export function buildSearchQuery(filters: SearchFilters): string {
  const parts: string[] = [];

  const query = filters.query?.trim();
  if (query) parts.push(query);

  if (filters.from?.trim()) parts.push(`f:${quote(validateEmail(filters.from, "from"))}`);
  if (filters.to?.trim()) parts.push(`t:${quote(validateEmail(filters.to, "to"))}`);
  if (filters.cc?.trim()) parts.push(`c:${quote(validateEmail(filters.cc, "cc"))}`);

  const subject = filters.subject?.trim();
  if (subject) {
    if (subject.length > 300) throw new LoreError("subject filter is too long (max 300 characters)", { kind: "invalid_input" });
    parts.push(`s:${quote(subject)}`);
  }

  if (filters.after || filters.before) {
    const after = filters.after ? validateDate(filters.after, "after") : DATE_MIN;
    const before = filters.before ? validateDate(filters.before, "before") : DATE_MAX;
    if (after > before) throw new LoreError("after must not be later than before", { kind: "invalid_input" });
    // Always the explicit YYYYMMDD..YYYYMMDD range. The bare single-day form (d:YYYYMMDD) also matches
    // the following day on lore, so single days use the same range with equal bounds.
    parts.push(`d:${after.replace(/-/g, "")}..${before.replace(/-/g, "")}`);
  }

  if (parts.length === 0) {
    throw new LoreError(
      "Provide at least one of: query, from, to, cc, subject, after, before",
      { kind: "invalid_input" }
    );
  }
  return parts.join(" ");
}
