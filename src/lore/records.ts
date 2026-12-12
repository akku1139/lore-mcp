import type { ParsedLoreMessage } from "./types";

/** Strip angle brackets and whitespace from a Message-ID. */
/**
 * The Message-ID token in a header value. Headers can carry comments after the ID, e.g.
 * "<id@host> (Someone's message of \"Mon, 9 Mar 2026 ...\")", so the token is taken, not the whole value.
 */
export function normalizeMid(value: string | null | undefined): string | null {
  if (!value) return null;
  const token = /<([^<>\s]+@[^<>\s]+)>/.exec(value)?.[1]
    ?? /([^\s<>()"',;]+@[^\s<>()"',;]+)/.exec(value)?.[1]
    ?? value.trim().replace(/^<|>$/g, "").trim();
  return token.length > 0 ? token : null;
}

export function referencesOf(value: string | null | undefined): string[] {
  if (!value) return [];
  const ids = value.match(/<[^>]+>|[^\s<>]+@[^\s<>]+/g) ?? [];
  return ids.map((id) => normalizeMid(id)).filter((id): id is string => id !== null);
}

export interface SubjectInfo {
  /** Subject without Re:/Fwd: prefixes and bracket tags. */
  clean: string;
  /** True for a patch or cover letter posting; false for replies, even when they quote the tag. */
  isPatch: boolean;
  /** "Re:" / "Aw:" reply. */
  isReply: boolean;
  /** "Fwd:" forward: relays another message; it is not a reply to anything and not a posting. */
  isForward: boolean;
  isCover: boolean;
  version: number | null;
  /** Patch number (1-based), 0 for a cover letter, null when the subject has no n/m. */
  index: number | null;
  total: number | null;
  /**
   * Version from the [PATCH vN] tag, read from replies too (a reply to v1 says [PATCH v1]).
   * null when the subject has no PATCH tag or no vN (an untagged PATCH counts as v1 only for postings).
   */
  versionTag: number | null;
}

export function parseSubject(subject: string | null): SubjectInfo {
  const raw = subject ?? "";
  // A patch tag is a leading bracket group: "[PATCH v2 1/3] ...". A [PATCH ...] quoted inside the
  // subject of a discussion ("History of const ... (was: [PATCH v1 02/19] ...)") is not a posting.
  const afterReplyPrefix = raw.replace(/^\s*((re|fwd?|aw)(\[\d+\])?:\s*)+/i, "");
  const leading = /^\s*((?:\[[^\]]*\]\s*)+)/.exec(afterReplyPrefix)?.[1] ?? "";
  const brackets = [...leading.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1] ?? "");
  const patchBracket = brackets.find((b) => /\bPATCH\b/i.test(b)) ?? null;
  const isReply = /^\s*((re|aw)(\[\d+\])?:\s*)+/i.test(raw);
  const isForward = /^\s*((fwd?)(\[\d+\])?:\s*)+/i.test(raw);
  const clean = raw
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/^\s*((re|fwd?|aw)(\[\d+\])?:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  // Best effort over real tag orders: "[PATCH RFC RESEND bluetooth-next v24 105/120]",
  // "[PATCH RESEND net-next v15 14/15]". The version is a standalone vN (so "v6.12" in a branch name
  // is not a version), and the patch position is the last n/m in the tag.
  const tagged = patchBracket === null ? null : /(?:^|\s)v(\d+)(?=\s|$)/i.exec(patchBracket);
  const versionTag = tagged ? Number(tagged[1]) : null;
  if (patchBracket === null || isReply || isForward) {
    return { clean, isPatch: false, isReply, isForward, isCover: false, version: null, index: null, total: null, versionTag };
  }
  const version = tagged;
  const positions = [...(patchBracket ?? "").matchAll(/(?:^|\s)(\d+)\s*\/\s*(\d+)(?=\s|$)/g)];
  const position = positions.length > 0 ? positions[positions.length - 1]! : null;
  const index = position ? Number(position[1]) : null;
  return {
    clean,
    isPatch: true,
    isReply: false,
    isForward: false,
    isCover: index === 0,
    version: version ? Number(version[1]) : 1,
    index,
    total: position ? Number(position[2]) : null,
    versionTag
  };
}

export const TRAILER_NAMES = [
  "Signed-off-by",
  "Reviewed-by",
  "Acked-by",
  "Tested-by",
  "Reported-by",
  "Suggested-by",
  "Co-developed-by",
  "Fixes",
  "Link",
  "Closes",
  "Cc"
] as const;

export interface Trailer {
  name: string;
  value: string;
  line: string;
}

const QUOTED_RE = /^\s*>/;

/** Lines of a message body that were written by the author (not quoted from earlier mail). */
export function ownLines(body: string): string[] {
  return body.split("\n").filter((line) => !QUOTED_RE.test(line));
}

const TRAILER_RE = new RegExp(`^\\s*(${TRAILER_NAMES.join("|")}):\\s*(.+?)\\s*$`, "i");

export function trailersOf(lines: string[]): Trailer[] {
  const out: Trailer[] = [];
  for (const line of lines) {
    const m = TRAILER_RE.exec(line);
    if (!m) continue;
    const canonical = TRAILER_NAMES.find((n) => n.toLowerCase() === m[1]!.toLowerCase()) ?? m[1]!;
    out.push({ name: canonical, value: m[2]!.trim(), line: line.trim() });
  }
  return out;
}

export type Verdict = "applied" | "queued" | "rejected" | "changes_requested" | "withdrawn";

export interface VerdictHit {
  verdict: Verdict;
  line: string;
  /** Git commit IDs or git.kernel.org commit links found on the same line. */
  commit: string | null;
  /** Branch named after "applied to" (e.g. 'for-next'). */
  branch: string | null;
}

/**
 * A status word under a negation: "no changes requested", "not withdrawn", "never applied".
 * Removed before the verdict patterns run, so the status words inside cannot match.
 */
const NEGATED_PHRASE_RE = /\b(no|not|never|without|nor|don'?t need|doesn'?t need|unapplied|un)\s+(further\s+|more\s+|any\s+|longer\s+)?(changes?[ -]requested|changes\s+needed|applied|queued|rejected|nacked|withdrawn|superseded)\b/gi;
const NEGATED_RE = /\b(not|never|un|no longer)\s*(applied|queued|rejected|withdrawn)\b|\bunapplied\b/i;

/**
 * Remarks about how a message was written or sent, not about the patch's content: quoting, top-posting,
 * HTML mail, mailer or client setup, git send-email usage. "Please fix your email quoting" is one of these.
 */
/** Words that name the code or the patch. A line with one of these is about the content, even if it also says "email". */
export const CONTENT_RE = /\b(v\d+|lock\w*|bug|driver|leak|race|null|typo|crash|locking|regression)\b/i;

export const MAIL_FORMAT_RE = /\b(e-?mail|mailer|mail (client|program|setup|software|tool)|quot(e|ing)|top-?post(ing)?|html (email|mail)|send-?email|mua|line[- ]wrap\w*|mime|plain text)\b/i;

/** Lines that are part of a diff or a code block, never prose. */
/**
 * Which lines sit inside a diff block. A block starts at "diff --git", at a hunk header "@@", or at a
 * "--- " line followed by "+++ " (a unified diff without git headers). Inside a block every line is part of
 * the diff: a context line is a single space (" "), so it does not end the block. A truly empty line ends it,
 * and so does any line that is not a diff line (prose after the diff).
 */
export function diffMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!inBlock) {
      const starts = /^diff --git /.test(line)
        || /^@@ /.test(line)
        || (/^--- /.test(line) && /^\+\+\+ /.test(lines[i + 1] ?? ""));
      if (starts) {
        inBlock = true;
        mask.push(true);
      } else {
        mask.push(false);
      }
      continue;
    }
    if (line === "") {
      inBlock = false;
      mask.push(false);
      continue;
    }
    if (/^( |\+|-|\\|@@ |diff |index |new file mode|deleted file mode|old mode|new mode|similarity index|rename (from|to) )/.test(line)) {
      mask.push(true);
      continue;
    }
    inBlock = false;
    mask.push(false);
  }
  return mask;
}

/** A line of a diff block, or a hunk header anywhere. */
export function isDiffLine(line: string, inBlock: boolean): boolean {
  return inBlock || /^@@ /.test(line) || /^diff --git /.test(line);
}

function hitsOf(lines: string[]): VerdictHit[] {
  const mask = diffMask(lines);
  const hits: VerdictHit[] = [];
  // A "commit: <sha>" line anywhere in the message is the message's commit, even when it is
  // several lines below "Applied, thanks!" (b4 puts it under the patch subject).
  const messageCommit = commitIdOf(lines.join("\n"));
  for (const [position, line] of lines.entries()) {
    if (NEGATED_RE.test(line) || isDiffLine(line, mask[position] ?? false)) continue;
    const trimmed = line.trim().replace(NEGATED_PHRASE_RE, " ");
    const found: Verdict[] = [];
    // Applied / queued / rejected count only as the subject of a short status line ("Applied, thanks!",
    // "Applied to for-next", "queued for v6.3"), not anywhere in a sentence ("I have applied everything").
    if (/^\W*applied\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(trimmed) || /\bapplied to ['"][^'"]+['"]/i.test(trimmed)) {
      found.push("applied");
    }
    if (/^\W*queued\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(trimmed) || /\bqueued to ['"]?[\w./-]+/i.test(trimmed)) found.push("queued");
    if (/^\W*(rejected|nacked)\s*[.,!;:-]*\s*(thanks\b|$)/i.test(trimmed) || /^\s*Nacked-by:/i.test(trimmed) || /^NAK\b/.test(trimmed)) found.push("rejected");
    // "changes requested" also comes as "changes-requested" (Patchwork bot: "pw-bot: changes-requested").
    // "Please fix your email quoting" is about how the reviewer's mail was written, not the patch: it is not
    // a request to change the code, so it is not counted (the author may still have to resend, but that is
    // a mailing problem, which the summary shows as a plain reply instead).
    const requestsChange = /\bchanges[ -]requested\b/i.test(trimmed)
      || (/\b(please (fix|resend|send)|needs (a )?v\d|please respin|v\d please)\b/i.test(trimmed)
        && !(MAIL_FORMAT_RE.test(trimmed) && !CONTENT_RE.test(trimmed)));
    if (requestsChange) {
      found.push("changes_requested");
    }
    if (/^\W*withdrawn\b/i.test(trimmed) || /\bwithdrawn\b/i.test(trimmed) && /\bpatch|series\b/i.test(trimmed)) found.push("withdrawn");
    if (found.length === 0) continue;
    // The commit usually sits on the same line or on a link line right after the verdict.
    const nearby = [trimmed, ...lines.slice(position + 1, position + 8).map((l) => l.trim())].join("\n");
    // A bare full SHA right after the verdict (e.g. ".../linus/<sha>") is accepted too.
    // A bare full SHA counts only outside a URL query string: "...doc.rst?id=<sha>" names a file's revision,
    // not the commit that applied the patch.
    const bareSha = /\b([0-9a-f]{40})\b/.exec(nearby.replace(/\?\S*/g, ""))?.[1];
    const commit = commitIdOf(nearby) ?? bareSha ?? messageCommit;
    const branch = /applied to\s+['"]?([A-Za-z0-9_./-]+)/i.exec(trimmed)?.[1] ?? null;
    for (const verdict of found) hits.push({ verdict, line: trimmed.slice(0, 300), commit, branch });
  }
  return hits;
}

/** Patch numbers mentioned as "n/m" in a body, used to tell whether a reply is about one patch. */
export function mentionedPatchNumbers(lines: string[]): number[] {
  const out = new Set<number>();
  for (const line of lines) {
    for (const m of line.matchAll(/\b(\d{1,3})\/(\d{1,3})\b/g)) out.add(Number(m[1]));
  }
  return [...out];
}

/**
 * A commit ID (7-40 hex) named by a "commit:" label or a kernel.org commit link. Abbreviated forms are
 * common on git.kernel.org (".../c/0e99ba6ce299"), so the length is not fixed at 40.
 */
export function commitIdOf(text: string): string | null {
  const patterns = [
    /\bcommit:?\s*([0-9a-f]{7,40})\b/i,
    /git\.kernel\.org\/\S*?\/c\/([0-9a-f]{7,40})\b/i,
    /\bcommit\/(?:\?id=)?([0-9a-f]{7,40})\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[1]!.toLowerCase();
  }
  return null;
}

/** One "[NN/TT] subject" line of an applied notice, with the commit line that follows it. */
export interface AppliedEntry {
  index: number;
  total: number;
  subject: string;
  commit: string | null;
  /** Branch named by the notice's "Applied to <branch>" line, if any. */
  branch: string | null;
}

export function appliedListOf(lines: string[]): AppliedEntry[] {
  const out: AppliedEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*\[(\d+)\/(\d+)\]\s*(.+?)\s*$/.exec(lines[i]!);
    if (!m) continue;
    let commit: string | null = null;
    for (let j = i + 1; j <= i + 2 && j < lines.length; j += 1) {
      if (/^\s*\[\d+\/\d+\]/.test(lines[j]!)) break;
      const c = commitIdOf(lines[j]!);
      if (c) {
        commit = c;
        break;
      }
    }
    out.push({ index: Number(m[1]), total: Number(m[2]), subject: m[3]!, commit, branch: null });
  }
  return out;
}

/**
 * An applied notice with per-patch lines. Each patch's commit belongs to its own line, so the
 * message-level verdict must not carry one of them; the branch from "Applied to <branch>" is shared.
 */
function appliedNoticeOf(lines: string[]): AppliedEntry[] {
  const entries = appliedListOf(lines);
  if (entries.length === 0) return entries;
  const branch = hitsOf(lines).find((h) => h.verdict === "applied" && h.branch)?.branch ?? null;
  return entries.map((e) => ({ ...e, branch }));
}

export interface ThreadRecord {
  index: number;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  date: string | null;
  from_name: string;
  from_email: string;
  to: string[];
  cc: string[];
  sender: string | null;
  subject: string | null;
  subject_info: SubjectInfo;
  mailing_list: string | null;
  /** Non-quoted lines of the body (or the whole body if it is undecodable: then empty). */
  own_lines: string[];
  body_undecodable: boolean;
  trailers: Trailer[];
  verdicts: VerdictHit[];
  applied_list: AppliedEntry[];
  mentioned_patch_numbers: number[];
  questions: string[];
}

function addressParts(value: unknown): { name: string; email: string } {
  if (!value || typeof value !== "object") return { name: "", email: typeof value === "string" ? value : "" };
  const v = value as { name?: string; address?: string };
  return { name: v.name ?? "", email: v.address ?? "" };
}

function addressList(values: unknown[]): string[] {
  return values
    .flatMap((value) => {
      if (value && typeof value === "object" && Array.isArray((value as { group?: unknown[] }).group)) {
        return (value as { group: unknown[] }).group.map(addressParts);
      }
      return [addressParts(value)];
    })
    .map((a) => a.email)
    .filter((e) => e.length > 0);
}

export function recordOf(index: number, message: ParsedLoreMessage): ThreadRecord {
  const from = addressParts(message.from);
  const lines = message.body_undecodable ? [] : ownLines(message.body);
  const mask = diffMask(lines);
  return {
    index,
    message_id: normalizeMid(message.message_id),
    in_reply_to: normalizeMid(message.in_reply_to),
    references: referencesOf(message.references),
    date: message.date,
    from_name: from.name,
    from_email: from.email,
    to: addressList(message.to),
    cc: addressList(message.cc),
    sender: message.sender,
    subject: message.subject,
    subject_info: parseSubject(message.subject),
    mailing_list: message.mailing_list,
    own_lines: lines,
    body_undecodable: message.body_undecodable,
    trailers: trailersOf(lines),
    verdicts: appliedListOf(lines).length > 0
      ? hitsOf(lines).map((v) => ({ ...v, commit: null }))
      : hitsOf(lines),
    applied_list: appliedNoticeOf(lines),
    mentioned_patch_numbers: mentionedPatchNumbers(lines),
    questions: lines
      .map((l, i) => ({ l, i }))
      .filter(({ l, i }) => !isDiffLine(l, mask[i] ?? false) && /\?\s*$/.test(l.trim()))
      .map(({ l }) => l.trim().slice(0, 200))
  };
}
