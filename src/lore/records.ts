import { messageIdKey } from "./identity.ts";
import { MAX_MESSAGE_BODY_CHARS } from "./limits.ts";
import type { ParsedLoreMessage } from "./types.ts";
import { diffMask, isHunkHeader } from "./diff.ts";

// Re-exported for callers that ask the status scan which lines are a diff.
export { diffMask };

/** Strip angle brackets and whitespace from a Message-ID. */
/**
 * The Message-ID token in a header value. Headers can carry comments after the ID, e.g.
 * "<id@host> (Someone's message of \"Mon, 9 Mar 2026 ...\")", so the token is taken, not the whole value.
 */
/**
 * The bare Message-ID of a header value. One identity rule for the whole server: identity.ts owns it
 * (search, thread reading and records all key messages the same way), and this is the name the model
 * layer uses.
 */
export const normalizeMid = (value: string | null | undefined): string | null => messageIdKey(value);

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
  //
  // A dotted vN.M is a version only where git puts the version - directly after the tags
  // ("[PATCH v2.1 1/3]"). The same shape later in the tag is a branch name ("[PATCH net-next v6.12
  // 2/3]"), so it stays a branch name. Folding an unparsed "v2.1" into version 1 made a revision
  // look like an original posting, which then collected the v1 series' replies as evidence.
  const dotted = patchBracket === null
    ? null
    : /^(?:\s*(?:PATCH|RFC|RESEND)\b)+\s+v(\d+)\.(\d+)(?=\s|$)/i.exec(patchBracket);
  const tagged = patchBracket === null ? null : /(?:^|\s)v(\d+)(?=\s|$)/i.exec(patchBracket);
  const versionFromTag = dotted ? Number(dotted[1]) : tagged ? Number(tagged[1]) : null;
  const versionTag = versionFromTag;
  if (patchBracket === null || isReply || isForward) {
    return { clean, isPatch: false, isReply, isForward, isCover: false, version: null, index: null, total: null, versionTag };
  }
  const positions = [...(patchBracket ?? "").matchAll(/(?:^|\s)(\d+)\s*\/\s*(\d+)(?=\s|$)/g)];
  const position = positions.length > 0 ? positions[positions.length - 1]! : null;
  const index = position ? Number(position[1]) : null;
  return {
    clean,
    isPatch: true,
    isReply: false,
    isForward: false,
    isCover: index === 0,
    version: versionFromTag ?? 1,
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
  /** True for an explicit zero-finding completion ("reviewed ... found no issues"). */
  clean?: boolean;
}

const SEVERITY_RE = /\[(?:Severity:\s*)?(Critical|High|Medium|Low)\]/i;
const SEVERITY_BULLET_RE = /^\s*[-*]\s*\[(Critical|High|Medium|Low)\]/i;
const AI_REVIEW_SUMMARY_RE = /\b(?:ai|automated)\s+(?:code\s+)?review\b[^\n]*?\b(\d+)\s+(?:potential\s+)?issues?\b/i;
// A standalone completion verdict such as "Sashiko has reviewed this patch and found no issues."
// Tied to the reviewed/found sentence so a multi-patch summary bullet ("Patches 1 and 3: no issues
// found.") is not mistaken for a clean review of the whole series.
const AI_REVIEW_CLEAN_RE = /\b(?:has\s+)?reviewed\b[^.\n]{0,160}?\bfound\s+(?:no|0|zero)\s+(?:potential\s+)?(?:issues?|findings?)\b/i;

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
  let clean = false;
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
    if (AI_REVIEW_CLEAN_RE.test(line)) clean = true;
  }
  // The opening list counts the findings; the "[Severity: X]" sections are the same findings again,
  // so take one or the other rather than adding them up.
  if (bullets > 0) return { severities: fromBullets, findings: bullets };
  if (markers > 0) return { severities: fromMarkers, findings: markers };
  if (announced !== null && announced > 0) return { severities: none, findings: announced };
  if (clean) return { severities: none, findings: 0, clean: true };
  return null;
}

const QUOTED_RE = /^\s*>/;

/** Lines of a message body that were written by the author (not quoted from earlier mail). */
export function ownLines(body: string): string[] {
  return body.split("\n").filter((line) => !QUOTED_RE.test(line));
}

/** A line that starts a new sentence, so it cannot be a wrapped continuation of the one above. */
const STARTS_NEW_BLOCK_RE = /^(?:[-*+>]\s|\[|\d+[.)]\s)/;
const TRAILER_LIKE_RE = new RegExp(`^\\s*(?:${TRAILER_NAMES.join("|")}):`, "i");

/**
 * The questions a message asks, with the lines they wrap over put back together. Taking only the
 * line that ends in "?" turned "Does X omit the required Y clock for\nmediatek,foo?" into
 * "mediatek,foo?" — the subject of the question was lost, which is the one part needed to answer it.
 */
/** A "?" that ends a prose question: followed by whitespace or end of text. Skips a URL query "?"
 *  (glued to the next token) while matching a line-final "right?" and an inline "returns NULL?  If". */
const QUESTION_END_RE = /\?(?=\s|$)/g;

/** Leading finding header ("[Severity: Low]", "- [Medium] tag", "1.", a quoted mark), not prose. */
function stripQuestionPrefix(text: string): string {
  return text
    .replace(/^\s*\[\s*Severity\s*:[^\]]*\]\s*/i, "")
    .replace(/^\s*\[\s*[^\]]*\]\s*/, "")
    .replace(/^\s*[-*+]\s+(?:\[[^\]]*\]\s*)?/, "")
    .replace(/^\s*\d+[.)]\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function questionsOf(lines: string[], mask: boolean[] = []): string[] {
  // Reconstruct hard-wrapped prose into paragraphs. Quoted reply lines ("> ..."), diff/code and
  // trailers are not the author's question text; blank lines, headers and trailers end a block.
  const paragraphs: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length > 0) {
      const text = buf.join(" ").replace(/\s+/g, " ").trim();
      if (text) paragraphs.push(text);
      buf = [];
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    // Quoted/diff/code context is not the author's prose: ">" reply quotes, diff/code lines, and the
    // tab- or space-indented excerpts some bots use instead of ">" (a ternary "?" in such code must
    // not be read as a prose question). The author's own replies and format=flowed wrap start at col 0.
    const indentedContext = /^(?:\t| {2,})/.test(line);
    if (isDiffLine(line, mask[i] ?? false) || /^\s*>/.test(line) || indentedContext) { flush(); continue; }
    if (trimmed === "" || TRAILER_LIKE_RE.test(trimmed)) { flush(); continue; }
    if (STARTS_NEW_BLOCK_RE.test(trimmed)) {
      // Close the previous paragraph and start a new block with this header; a marker that itself
      // ends in "?" ("- Does X?") is still captured after prefix stripping.
      flush();
      buf = [trimmed];
      continue;
    }
    buf.push(trimmed);
  }
  flush();

  // Each prose "?" terminates one question; wrapped context is joined and inline marks are found.
  const questions: string[] = [];
  for (const para of paragraphs) {
    QUESTION_END_RE.lastIndex = 0;
    let start = 0;
    let m: RegExpExecArray | null;
    while ((m = QUESTION_END_RE.exec(para)) !== null) {
      const end = m.index + 1; // include the '?'
      const q = stripQuestionPrefix(para.slice(start, end));
      start = end;
      if (q.length >= 4 && /[A-Za-z]/.test(q) && q.endsWith("?") && !/^https?:\/\//i.test(q)) {
        if (!questions.includes(q)) questions.push(q);
      }
    }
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
  /** Patch numbers the verdict names ("withdraw patch 1/2" gives [1]); it is about those patches. */
  patches?: number[];
  /** The total those numbers are out of ("1/2" gives 2), which ties them to one series. */
  patchTotal?: number;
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

/** A withdrawal verb. "withdrawn" alone is a verb form too, but it needs an object to count. */
const WITHDRAW_VERB_RE = /\b(withdraw(?:n|ing|s)?|drop(?:ping|s)?|disregard(?:ing|s)?|scrap(?:ping|s)?|abandon(?:ing|s)?)\b/i;

/** Hedged or indirect intent is not a decision: "I might withdraw", "I wonder whether we should drop". */
const HEDGE_RE = /\b(?:might|may|could|would|perhaps|possibly|maybe|probably|likely|considering|wonder(?:ing)?|whether|if)\b/i;

/** The object of a withdrawal has to be this submission, not a specification, a version or a commit. */
const SERIES_OBJECT_RE = /\b(?:this|the|these|my|our|current)\s+(?:\w+\s+){0,2}(?:series|patches|patch\s+set|set|submission)\b/i;
const PATCH_OBJECT_RE = /\b(?:this|the|that|my|our)\s+patch\b/i;

/**
 * The patch numbers a clause names ("patch 1/2", "patches 1 and 2"), and the total the numbers are
 * out of ("1/2" gives 2): the total says which series the numbers belong to when a thread holds more
 * than one of the same version.
 */
export function patchNumbersIn(text: string): { indexes: number[]; total: number | null } {
  const match = /\bpatch(?:es)?\s+([0-9][0-9\s,/andto-]*)/i.exec(text);
  if (!match) return { indexes: [], total: null };
  // "patch 1 / 2" is a position, the way parseSubject() reads it. Splitting on whitespace alone
  // turned it into the two patch numbers 1 and 2, which withdrew a patch the clause never named.
  const tokens = match[1]!.replace(/(\d+)\s*\/\s*(\d+)/g, "$1/$2");
  const indexes: number[] = [];
  let total: number | null = null;
  for (const token of tokens.split(/[\s,]+/)) {
    if (token === "" || /^(?:and|to|-|\/)$/i.test(token)) continue;
    const range = /^(\d+)\s*\/\s*(\d+)$/.exec(token);
    const value = Number.parseInt(token, 10);
    if (!Number.isFinite(value)) break; // a verb follows ("and respin"): the list is over
    indexes.push(value);
    if (range && total === null) total = Number.parseInt(range[2]!, 10);
  }
  return { indexes, total };
}

/**
 * What a clause withdraws, if it withdraws anything. The verb alone is not enough: "<X> is withdrawn"
 * about a specification, a version or another project says nothing about this submission, and a
 * withdrawal of "patch 1/2" belongs to that patch rather than to whatever mail answers it.
 */
const STOP_WORK_RE = /\bno\s+longer\s+(?:pursuing|submitting|sending|working\s+on)\s+(?:this|these|the|it)\b/i;

function withdrawalOf(clause: string): { scope?: "series" | "patch"; patches?: number[]; patchTotal?: number } | null {
  const text = clause.trim();
  if (text === "" || isQuestionClause(text)) return null;
  // "I am no longer pursuing this" stops the work without naming what it covers.
  const stop = STOP_WORK_RE.exec(text);
  if (stop) {
    const after = text.slice(stop.index);
    return SERIES_OBJECT_RE.test(after) ? { scope: "series" } : {};
  }
  const verb = WITHDRAW_VERB_RE.exec(text);
  if (!verb) return null;
  // "Not only should we withdraw this series" is a positive statement.
  const stated = text.replace(/^not\s+only\b/i, "");
  if (negatedBefore(stated, stated.indexOf(verb[0]))) return null;
  if (HEDGE_RE.test(text.slice(0, verb.index))) return null;
  const after = text.slice(verb.index);
  // "was already withdrawn by the maintainer" reports someone else's past act, not this decision.
  if (/\b(?:is|was|were|has\s+been|have\s+been|had\s+been)\s+(?:\w+\s+)?(?:withdrawn|dropped)\b[^.;]*\bby\s+\S+/i.test(text)) return null;
  const { indexes, total } = patchNumbersIn(after);
  if (indexes.length > 0) return { scope: "patch", patches: indexes, ...(total !== null ? { patchTotal: total } : {}) };
  if (PATCH_OBJECT_RE.test(after)) return { scope: "patch" };
  if (SERIES_OBJECT_RE.test(after) || SERIES_OBJECT_RE.test(text)) return { scope: "series" };
  return null;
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
    const found: Array<{ verdict: Verdict; scope?: "series" | "patch"; patches?: number[]; patchTotal?: number }> = [];
    for (const rawClause of trimmed.split(CLAUSE_SPLIT_RE)) {
      const clause = rawClause.trim();
      if (clause === "" || isQuestionClause(clause)) continue;
      // Each clause is judged on its own: "Applied, but not queued" states one and denies the other.
      const negatedClause = NEGATED_RE.test(clause) || /\bun(?:applied|queued|rejected|withdrawn)\b/i.test(clause);
      const status = clause.replace(NEGATED_PHRASE_RE, " ");
      if (!negatedClause) {
        if (/^\W*applied\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(status) || /\bapplied to ['"][^'"]+['"]/i.test(status)) {
          found.push({ verdict: "applied" });
        }
        if (/^\W*queued\s*[.,!;:-]*\s*(thanks\b|to\s|$)/i.test(status) || /\bqueued to ['"]?[\w./-]+/i.test(status)) found.push({ verdict: "queued" });
        if (/^\W*(rejected|nacked)\s*[.,!;:-]*\s*(thanks\b|$)/i.test(status) || /^\s*Nacked-by:/i.test(status) || /^NAK\b/.test(status)) found.push({ verdict: "rejected" });
        const requestsChange = /\bchanges[ -]requested\b/i.test(status)
          || (/\b(please (fix|resend|send)|needs (a )?v\d|please respin|v\d please)\b/i.test(status)
            && !(MAIL_FORMAT_RE.test(status) && !CONTENT_RE.test(status)));
        if (requestsChange) found.push({ verdict: "changes_requested" });
      }
      const withdrawal = withdrawalOf(clause);
      if (withdrawal) found.push({ verdict: "withdrawn", ...withdrawal });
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
    const seen = new Set<string>();
    for (const hit of found) {
      const key = `${hit.verdict}|${hit.scope ?? ""}|${(hit.patches ?? []).join(",")}|${hit.patchTotal ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        verdict: hit.verdict,
        line: trimmed.slice(0, 300),
        commit,
        branch,
        ...(hit.scope ? { scope: hit.scope } : {}),
        ...(hit.patches ? { patches: hit.patches } : {}),
        ...(hit.patchTotal !== undefined ? { patchTotal: hit.patchTotal } : {})
      });
    }
  }
  return hits;
}

/** Patch numbers mentioned as "n/m" in a body, used to tell whether a reply is about one patch. */
export function mentionedPatchNumbers(lines: string[]): number[] {
  const out = new Set<number>();
  for (const line of lines) {
    // "1/2" is a position only when neither side belongs to a longer number: "6.12/6.13" is a pair
    // of kernel versions, "2024/01/02" a date, "lore.kernel.org/1/2" a path. Reading those as patch
    // numbers made a reply look like it talked about another patch, which drops its attribution.
    for (const m of line.matchAll(/(?<![\d./])(\d{1,3})\s*\/\s*(\d{1,3})(?![\d./])/g)) {
      const index = Number(m[1]);
      const total = Number(m[2]);
      if (index >= 1 && index <= total) out.add(index);
    }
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
  /**
   * The parser clipped this body at MAX_MESSAGE_BODY_CHARS. The thread page reports the same thing per
   * message; series / status / summary read the record, so without this they analysed a clipped body as
   * if it were whole and silently lost whatever sat at the end (trailers, an applied notice).
   */
  body_truncated: boolean;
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

/**
 * A note for a result whose bodies were clipped by the parser. The tools that read records (series,
 * status, summary) have no per-message truncation field, so without this a clipped body was analysed
 * as if it were whole.
 */
export function truncationNote(records: ThreadRecord[]): string | null {
  const clipped = records.filter((r) => r.body_truncated).length;
  return clipped === 0
    ? null
    : `${clipped} message body(s) were clipped at ${MAX_MESSAGE_BODY_CHARS} characters; trailers, verdicts or ` +
      "applied notices at the end of those mails may be missing (lore_get_thread reports which)";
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
    body_truncated: message.body_truncated,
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
