import type { ParsedLoreMessage } from "./types";
import { diffMask, isHunkHeader } from "./diff";

// Re-exported for callers that ask the status scan which lines are a diff.
export { diffMask };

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

/** An automated code review (Sashiko and similar bots), as far as it can be read from the text. */
export interface ReviewReport {
  /** Each finding the bot lists, by severity. */
  severities: { critical: number; high: number; medium: number; low: number };
  /** How many findings the message announces or lists. */
  findings: number;
}

const SEVERITY_RE = /\[(?:Severity:\s*)?(Critical|High|Medium|Low)\]/i;
const SEVERITY_BULLET_RE = /^\s*[-*]\s*\[(Critical|High|Medium|Low)\]/i;
const AI_REVIEW_SUMMARY_RE = /\b(?:ai|automated)\s+(?:code\s+)?review\b[^\n]*?\b(\d+)\s+(?:potential\s+)?issues?\b/i;

/**
 * A reply that is an automated review of the patch it answers. These bots report findings as
 * "- [High] subject" or "[Severity: High]" instead of a Reviewed-by trailer, so without this they
 * looked like an ordinary reply that happens to ask questions, and their findings never reached the
 * patch status.
 */
export function reviewReportOf(lines: string[]): ReviewReport | null {
  const none = { critical: 0, high: 0, medium: 0, low: 0 };
  const fromBullets = { ...none };
  const fromMarkers = { ...none };
  let bullets = 0;
  let markers = 0;
  let announced: number | null = null;
  for (const line of lines) {
    const bullet = SEVERITY_BULLET_RE.exec(line);
    if (bullet) {
      bullets += 1;
      fromBullets[bullet[1]!.toLowerCase() as keyof typeof fromBullets] += 1;
      continue;
    }
    const marker = SEVERITY_RE.exec(line);
    if (marker) {
      markers += 1;
      fromMarkers[marker[1]!.toLowerCase() as keyof typeof fromMarkers] += 1;
      continue;
    }
    const summary = AI_REVIEW_SUMMARY_RE.exec(line);
    if (summary) announced = Number(summary[1]);
  }
  // The opening list counts the findings; the "[Severity: X]" sections are the same findings again,
  // so take one or the other rather than adding them up.
  if (bullets > 0) return { severities: fromBullets, findings: bullets };
  if (markers > 0) return { severities: fromMarkers, findings: markers };
  if (announced !== null && announced > 0) return { severities: none, findings: announced };
  return null;
}

const QUOTED_RE = /^\s*>/;

/** Lines of a message body that were written by the author (not quoted from earlier mail). */
export function ownLines(body: string): string[] {
  return body.split("\n").filter((line) => !QUOTED_RE.test(line));
}

/** A line that starts a new sentence, so it cannot be a wrapped continuation of the one above. */
const STARTS_NEW_BLOCK_RE = /^(?:[-*+>]\s|\[|\d+[.)]\s)/;
const ENDS_SENTENCE_RE = /[.:;!?]\s*$/;
const TRAILER_LIKE_RE = new RegExp(`^\\s*(?:${TRAILER_NAMES.join("|")}):`, "i");

/**
 * The questions a message asks, with the lines they wrap over put back together. Taking only the
 * line that ends in "?" turned "Does X omit the required Y clock for\nmediatek,foo?" into
 * "mediatek,foo?" — the subject of the question was lost, which is the one part needed to answer it.
 */
export function questionsOf(lines: string[], mask: boolean[] = []): string[] {
  const questions: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (isDiffLine(line, mask[index] ?? false)) continue;
    if (!/\?\s*$/.test(line.trim())) continue;
    const parts = [line.trim()];
    for (let back = index - 1; back >= 0 && parts.length < 8; back -= 1) {
      const previous = lines[back]!;
      const trimmed = previous.trim();
      if (trimmed === "" || isDiffLine(previous, mask[back] ?? false)) break;
      if (STARTS_NEW_BLOCK_RE.test(trimmed) || TRAILER_LIKE_RE.test(trimmed)) break;
      if (ENDS_SENTENCE_RE.test(trimmed)) break;
      parts.unshift(trimmed);
    }
    const question = parts.join(" ").replace(/\s+/g, " ").slice(0, 300);
    if (!questions.includes(question)) questions.push(question);
  }
  return questions;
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
  /**
   * What a rejection or withdrawal is about: the whole series ("drop this series") or one patch
   * ("drop this patch"). Undefined when the line does not say, and then it is never widened to the
   * series by the attribution: silence is not an explicit series scope.
   */
  scope?: "series" | "patch";
}

/**
 * A status word under a negation: "no changes requested", "not withdrawn", "never applied".
 * Removed before the verdict patterns run, so the status words inside cannot match.
 */
const NEGATED_PHRASE_RE = /\b(no|not|never|without|nor|don'?t need|doesn'?t need|unapplied|un)\s+(further\s+|more\s+|any\s+|longer\s+)?(changes?[ -]requested|changes\s+needed|applied|queued|rejected|nacked|withdrawn|superseded)\b/gi;
const NEGATED_RE = new RegExp(
  "\\b(?:not|never|no\\s+longer)\\b(?:\\s+\\w+){0,3}\\s+(?:applied|queued|rejected|withdrawn)\\b" +
    "|\\bunapplied\\b" +
    "|\\b(?:not|never)\\s+(?:yet\\s+)?been\\b",
  "i"
);

/**
 * Ways of withdrawing without the word "withdrawn": "Please ignore and drop this series. Sorry for the
 * noise!" is a withdrawal, and it was read as a plain reply that happens to ask a question.
 */
const WITHDRAW_PHRASE_RE = new RegExp(
  "\\b(?:" + [
    "(?:please\\s+)?(?:ignore\\s+(?:and|&)\\s+|just\\s+)?(?:drop|disregard)\\s+(?:this|the|that|my|these)\\s+(?:\\w+\\s+){0,2}(?:series|patches|patch|set|submission)",
    "(?:i\\s+(?:am|'m)\\s+)?withdraw(?:ing|n)?\\s+(?:this|the|my|these)\\s+(?:\\w+\\s+){0,2}(?:series|patches|patch|set|submission)",
    "(?:scrap|abandon|shelve)\\s+(?:this|the|my)\\s+(?:\\w+\\s+){0,2}(?:series|patches|patch|set|submission)",
    "no\\s+longer\\s+(?:pursuing|submitting|sending)\\s+(?:this|the|these)",
    "(?:this|the)\\s+series\\s+(?:is|has\\s+been)\\s+withdrawn"
  ].join("|") + ")\\b",
  "i"
);

/**
 * A verdict is stated per clause, not per line: "I will drop this series, but should I keep patch 2?"
 * states a withdrawal and asks something else, and "Please drop this series. I would not drop the
 * other patch." negates only its second clause.
 */
const CLAUSE_SPLIT_RE = /(?<=[.!?;:])\s+|,\s+/;

/**
 * A clause that asks something: "Should this series be withdrawn?" is a question, not a withdrawal.
 * The question mark can sit at the end of a later comma-clause ("Should I drop this series, or
 * respin it?"), so a clause that opens with an interrogative is a question on its own.
 */
function isQuestionClause(clause: string): boolean {
  if (/\?\s*$/.test(clause)) return true;
  return /^(?:should|shall|is|are|was|were|has|have|do|does|did|can|could|would|will|may|might|why|what|how|who|when|where)\b/i.test(clause);
}

/**
 * A negation in front of the match reverses it: "I'm not withdrawing this series", "won't withdraw",
 * "I do not think we should withdraw", "there is no reason to drop".
 */
function negatedBefore(clause: string, index: number): boolean {
  return /n't\b|\b(?:not|never|no|nor|none)\b/i.test(clause.slice(0, index));
}

/** What the phrase itself says is withdrawn; undefined when it does not say ("no longer pursuing this"). */
function withdrawalScopeOf(text: string): "series" | "patch" | undefined {
  if (/\b(series|patches|patch\s+set|set|submission)\b/i.test(text)) return "series";
  if (/\bpatch\b/i.test(text)) return "patch";
  return undefined;
}

/**
 * Remarks about how a message was written or sent, not about the patch's content: quoting, top-posting,
 * HTML mail, mailer or client setup, git send-email usage. "Please fix your email quoting" is one of these.
 */
/** Words that name the code or the patch. A line with one of these is about the content, even if it also says "email". */
export const CONTENT_RE = /\b(v\d+|lock\w*|bug|driver|leak|race|null|typo|crash|locking|regression)\b/i;

export const MAIL_FORMAT_RE = /\b(e-?mail|mailer|mail (client|program|setup|software|tool)|quot(e|ing)|top-?post(ing)?|html (email|mail)|send-?email|mua|line[- ]wrap\w*|mime|plain text)\b/i;

/**
 * A line of a diff block, or a diff start anywhere. The hunk header is validated the same way as in
 * isDiffStart(), so prose that happens to begin with "@@ " is not mistaken for a diff line and its
 * verdict is not skipped.
 */
export function isDiffLine(line: string, inBlock: boolean): boolean {
  return inBlock || isHunkHeader(line) || line.startsWith("diff --git ");
}

function hitsOf(lines: string[]): VerdictHit[] {
  const mask = diffMask(lines);
  const hits: VerdictHit[] = [];
  // A "commit: <sha>" line anywhere in the message is the message's commit, even when it is
  // several lines below "Applied, thanks!" (b4 puts it under the patch subject).
  const messageCommit = commitIdOf(lines.join("\n"));
  for (const [position, line] of lines.entries()) {
    if (isDiffLine(line, mask[position] ?? false)) continue;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    // A negation of a status word kills the status verdicts on this line, but not every clause: a
    // withdrawal later on the line is still read (and vice versa).
    const negatedLine = NEGATED_RE.test(line);
    const status = trimmed.replace(NEGATED_PHRASE_RE, " ");
    const found: Verdict[] = [];
    const scopeOf: Partial<Record<Verdict, "series" | "patch">> = {};
    // Applied / queued / rejected count only as the subject of a short status line ("Applied, thanks!",
    // "Applied to for-next", "queued for v6.3"), not anywhere in a sentence ("I have applied everything").
    if (!negatedLine) {
      if (/^\W*applied\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(status) || /\bapplied to ['"][^'"]+['"]/i.test(status)) {
        found.push("applied");
      }
      if (/^\W*queued\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(status) || /\bqueued to ['"]?[\w./-]+/i.test(status)) found.push("queued");
      if (/^\W*(rejected|nacked)\s*[.,!;:-]*\s*(thanks\b|$)/i.test(status) || /^\s*Nacked-by:/i.test(status) || /^NAK\b/.test(status)) found.push("rejected");
    }
    // "changes requested" also comes as "changes-requested" (Patchwork bot: "pw-bot: changes-requested").
    // "Please fix your email quoting" is about how the reviewer's mail was written, not the patch: it is not
    // a request to change the code, so it is not counted (the author may still have to resend, but that is
    // a mailing problem, which the summary shows as a plain reply instead).
    const requestsChange = !negatedLine && (/\bchanges[ -]requested\b/i.test(status)
      || (/\b(please (fix|resend|send)|needs (a )?v\d|please respin|v\d please)\b/i.test(status)
        && !(MAIL_FORMAT_RE.test(status) && !CONTENT_RE.test(status))));
    if (requestsChange) {
      found.push("changes_requested");
    }
    // A withdrawal is stated, not asked: "Should I drop this series?" is a question, and "no need to
    // drop it" is its opposite, so neither counts. What is being withdrawn decides the scope: the
    // object of the phrase, not any mention of "series" on the line ("drop this patch, the series
    // continues" is about one patch).
    if (!found.includes("withdrawn")) {
      for (const clause of trimmed.split(CLAUSE_SPLIT_RE)) {
        const text = clause.trim();
        if (text === "" || isQuestionClause(text)) continue;
        const phrase = WITHDRAW_PHRASE_RE.exec(text);
        const stated = /\bwithdrawn\b/i.exec(text);
        const match = phrase ?? stated;
        if (!match || negatedBefore(text, match.index)) continue;
        found.push("withdrawn");
        const scope = withdrawalScopeOf(phrase ? phrase[0] : text);
        if (scope) scopeOf.withdrawn = scope;
        break;
      }
    }

    if (found.length === 0) continue;
    // The commit usually sits on the same line or on a link line right after the verdict.
    const nearby = [trimmed, ...lines.slice(position + 1, position + 8).map((l) => l.trim())].join("\n");
    // A bare full SHA right after the verdict (e.g. ".../linus/<sha>") is accepted too.
    // A bare full SHA counts only outside a URL query string: "...doc.rst?id=<sha>" names a file's revision,
    // not the commit that applied the patch.
    const bareSha = /\b([0-9a-f]{40})\b/.exec(nearby.replace(/\?\S*/g, ""))?.[1];
    const commit = commitIdOf(nearby) ?? bareSha ?? messageCommit;
    const branch = /applied to\s+['"]?([A-Za-z0-9_./-]+)/i.exec(trimmed)?.[1] ?? null;
    for (const verdict of found) {
      const scope = scopeOf[verdict];
      hits.push({ verdict, line: trimmed.slice(0, 300), commit, branch, ...(scope ? { scope } : {}) });
    }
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
  /**
   * The author with a relay applied: when the mail was reposted by B4 Relay (or similar), From is
   * the relay and X-Original-From names the person. Equal to from_* when there is no such header.
   */
  author_name: string;
  author_email: string;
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
  /** Set when the message is an automated review (it lists findings by severity). */
  review_report: ReviewReport | null;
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
  const original = addressParts(message.original_from);
  const author = original.email ? original : from;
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
    author_name: author.name,
    author_email: author.email,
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
    questions: questionsOf(lines, mask),
    review_report: reviewReportOf(lines)
  };
}
