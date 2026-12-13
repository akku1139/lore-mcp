import type { ThreadRecord } from "./records.ts";
import { parseSubject, truncationNote } from "./records.ts";
import type { SeriesResult } from "./series.ts";
import type { PatchStatus } from "./status.ts";

export const SUMMARY_LIMITS = { timeline: 200, participants: 50, decisions: 50, questions: 30 } as const;

/**
 * cover / patch: a posting. review / decision / question: a reply that says something specific. reply: any
 * other reply. pull_request / announcement: a top-level posting of that kind. other: anything else (a
 * top-level discussion). A top-level message is never called a reply.
 */
export type TimelineKind = "cover" | "patch" | "review" | "decision" | "question" | "reply" | "pull_request" | "announcement" | "forward" | "other";

export interface ThreadSummary {
  message_id: string | null;
  subject: string | null;
  message_count: number;
  /** Earliest message by its Date header (ties by archive order). */
  first_post: { message_id: string | null; from: string; date: string | null } | null;
  /** Latest message by its Date header. */
  last_message: { message_id: string | null; from: string; date: string | null } | null;
  /** First and last entries in archive order (lore's order), which need not match the Date order. */
  archive_first: { message_id: string | null; from: string; date: string | null } | null;
  archive_last: { message_id: string | null; from: string; date: string | null } | null;
  participants: Array<{ email: string; name: string; messages: number }>;
  participants_truncated: boolean;
  series: { version: number | null; total: number | null; cover_message_id: string | null } | null;
  timeline: Array<{ index: number; message_id: string | null; date: string | null; from: string; subject: string | null; kind: TimelineKind }>;
  timeline_truncated: boolean;
  decisions: Array<{ verdict: string; message_id: string | null; from: string; date: string | null; line: string; commit: string | null; branch: string | null }>;
  decisions_truncated: boolean;
  open_questions: Array<{
    message_id: string | null;
    from: string;
    date: string | null;
    question: string;
    /**
     * "open": the patch it concerns is not applied. "possibly_answered": the patch it concerns is applied
     * (see evidence_message_id). "unknown": no patch can be matched, so nothing is claimed either way.
     */
    state: "open" | "possibly_answered" | "unknown";
    evidence_message_id: string | null;
  }>;
  open_questions_truncated: boolean;
  /**
   * Questions that a later reply from someone else answered directly. They are not open, but they are
   * still reported: a message the timeline calls a "question" should never leave the reader wondering
   * why open_questions is empty.
   */
  answered_questions: Array<{
    message_id: string | null;
    from: string;
    date: string | null;
    question: string;
    answered_by_message_id: string | null;
    answered_by: string;
    answered_date: string | null;
  }>;
  answered_questions_truncated: boolean;
  notes: string[];
}

/** The author, after a relay's X-Original-From is applied. */
function who(r: ThreadRecord): string {
  return r.author_email || r.author_name || r.from_email || r.from_name;
}

/**
 * The patch a message is about: the patch it replies to, or the only patch with the same subject.
 * Returns null when the match is missing or ambiguous.
 */
function patchOwnerOf(
  r: ThreadRecord,
  index: PatchIndex,
  cover: { message_id: string | null; clean: string } | null
): PatchStatus | null {
  // The posting itself: a question asked in a patch's own body is about that patch. Checked before
  // In-Reply-To because a patch replies to its cover letter, which would otherwise make every
  // question asked in a patch body look like a cover-letter question (and so about no patch).
  if (r.message_id) {
    const own = index.byMessageId.get(r.message_id);
    if (own) return own;
  }
  if (r.in_reply_to) {
    const direct = index.byMessageId.get(r.in_reply_to);
    if (direct) return direct;
    // A question put to the cover letter is about the series, not about the patch whose title
    // happens to match the cover's ("[PATCH 0/2] foo" and "[PATCH 1/2] foo" share a clean subject).
    if (cover?.message_id && r.in_reply_to === cover.message_id) return null;
  }
  const clean = r.subject_info.clean.toLowerCase();
  if (!clean) return null;
  if (cover && cover.clean.toLowerCase() === clean) return null;
  const tag = r.subject_info.versionTag;
  const same = (index.byCleanSubject.get(clean) ?? [])
    .filter((p) => tag === null || p.version === null || tag === p.version);
  return same.length === 1 ? same[0]! : null;
}

interface PatchIndex {
  byMessageId: Map<string, PatchStatus>;
  byCleanSubject: Map<string, PatchStatus[]>;
}

/**
 * Look patches up instead of scanning them once per record: a thread whose summary is requested can
 * hold hundreds of patches, and `statuses.find(...)` / `statuses.filter(...)` per message is O(N*P).
 * parseSubject() also runs once per patch here instead of once per record.
 */
function indexPatches(statuses: PatchStatus[]): PatchIndex {
  const byMessageId = new Map<string, PatchStatus>();
  const byCleanSubject = new Map<string, PatchStatus[]>();
  for (const patch of statuses) {
    if (patch.message_id) byMessageId.set(patch.message_id, patch);
    const clean = patch.subject ? parseSubject(patch.subject).clean.toLowerCase() : "";
    const list = byCleanSubject.get(clean);
    if (list) list.push(patch);
    else byCleanSubject.set(clean, [patch]);
  }
  return { byMessageId, byCleanSubject };
}

/** The same decision from the same message is one decision, even when that mail is archived twice. */
function uniqueDecisions<T extends { message_id: string | null; verdict: string; line: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((d) => {
    const k = `${d.message_id}|${d.verdict}|${d.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function kindOf(r: ThreadRecord): TimelineKind {
  if (r.subject_info.isPatch && r.subject_info.index === 0) return "cover";
  if (r.subject_info.isPatch) return "patch";
  // A forward relays someone else's message. Its verdicts and questions are quoted, not the forwarder's, so it
  // is classified by what it relays and never as a decision or a reply.
  if (r.subject_info.isForward) {
    const subject = r.subject ?? "";
    if (/\[ANNOUNCE\]|\bannounc|\brelease notice\b|\breleased?\b/i.test(subject)) return "announcement";
    if (/\b(pull[ -]request|git pull)\b/i.test(subject)) return "pull_request";
    return "forward";
  }
  const isReply = r.subject_info.isReply || r.in_reply_to !== null;
  if (r.trailers.some((t) => /^(Reviewed-by|Acked-by|Tested-by)$/.test(t.name))) return "review";
  // An automated review is a review: it reports findings (and often phrases them as questions), so
  // classifying it as a "question" hid the review behind the questions it asks.
  if (r.review_report) return "review";
  if (r.verdicts.length > 0) return "decision";
  if (isReply && r.questions.length > 0) return "question";
  if (isReply) return "reply";
  const subject = r.subject ?? "";
  if (/\b(pull[ -]request|git pull)\b/i.test(subject)) return "pull_request";
  if (/\[ANNOUNCE\]|\bannounc|\brelease notice\b|\breleased?\b/i.test(subject)) return "announcement";
  return "other";
}

/**
 * Summarise a thread from its parsed records (archive order). Nothing is inferred beyond what the
 * messages state; every decision and open question carries the Message-ID it came from.
 */
export function summarizeThread(
  records: ThreadRecord[],
  series: SeriesResult,
  rootMessageId: string | null,
  statuses: PatchStatus[] = []
): ThreadSummary {
  const notes: string[] = [];
  const truncated = truncationNote(records);
  if (truncated) notes.push(truncated);
  const archiveFirst = records[0] ?? null;
  const archiveLast = records[records.length - 1] ?? null;
  // Time order comes from the Date headers. Archive order can differ (a series is archived in several batches).
  const timeOf = (r: ThreadRecord): number | null => {
    const t = r.date ? Date.parse(r.date) : Number.NaN;
    return Number.isNaN(t) ? null : t;
  };
  const dated = records
    .filter((r) => timeOf(r) !== null)
    .sort((a, b) => timeOf(a)! - timeOf(b)! || a.index - b.index);
  const first = dated[0] ?? archiveFirst;
  const last = dated[dated.length - 1] ?? archiveLast;

  const counts = new Map<string, { email: string; name: string; messages: number }>();
  for (const r of records) {
    const key = who(r).toLowerCase();
    if (!key) continue;
    const entry = counts.get(key) ?? { email: r.author_email || r.from_email, name: r.author_name || r.from_name, messages: 0 };
    entry.messages += 1;
    counts.set(key, entry);
  }
  const participants = [...counts.values()].sort((a, b) => b.messages - a.messages);

  const timelineAll = records.map((r) => ({
    index: r.index,
    message_id: r.message_id,
    date: r.date,
    from: who(r),
    subject: r.subject,
    kind: kindOf(r)
  }));

  // Forwards relay other people's verdicts and questions; they are not decisions or open questions of this thread.
  const decisionsAll = uniqueDecisions(records.filter((r) => !r.subject_info.isForward).flatMap((r) =>
    r.verdicts.map((v) => ({
      verdict: v.verdict,
      message_id: r.message_id,
      from: who(r),
      date: r.date,
      line: v.line,
      commit: v.commit,
      branch: v.branch
    }))
  ));

  // A direct reply from someone else closes a question; it is reported under answered_questions together
  // with the reply that closed it, so nothing a reviewer said disappears from the summary. Otherwise the
  // question is judged by the patch it concerns: if that patch is applied, it is possibly answered (the
  // applied notice is the evidence); if it is not, it is open; if no patch can be matched, the state is
  // unknown rather than guessed.
  const openQuestions: ThreadSummary["open_questions"] = [];
  const answeredQuestions: ThreadSummary["answered_questions"] = [];
  // Replies indexed by the message they answer. Scanning every record per question made a thread
  // full of questions O(N²); each parent's reply list is visited at most once below.
  const repliesByParent = new Map<string, ThreadRecord[]>();
  for (const r of records) {
    if (!r.in_reply_to) continue;
    const list = repliesByParent.get(r.in_reply_to);
    if (list) list.push(r);
    else repliesByParent.set(r.in_reply_to, [r]);
  }
  const patchIndex = indexPatches(statuses);
  const coverId = series.cover_letter?.message_id ?? null;
  const coverRecord = coverId ? records.find((x) => x.message_id === coverId) ?? null : null;
  const cover = coverId && coverRecord
    ? { message_id: coverId, clean: coverRecord.subject_info.clean }
    : null;
  /** Later than the question: by Date when both carry one, by archive order otherwise. */
  const isLater = (candidate: ThreadRecord, question: ThreadRecord): boolean => {
    const q = Date.parse(question.date ?? "");
    const c = Date.parse(candidate.date ?? "");
    if (!Number.isNaN(q) && !Number.isNaN(c) && q !== c) return c > q;
    return candidate.index > question.index;
  };
  /** Addresses are case-insensitive (RFC 5321): "Ann@X.org" and "ann@x.org" are one person. */
  const askedBy = (r: ThreadRecord): string => (r.author_email || r.from_email).toLowerCase();
  /**
   * A status notice ("Applied, thanks!", "/pub/scm/... applied") states an outcome, it does not
   * answer a question: counting one as the answer reported the maintainer as having answered a code
   * question with a one-line "applied", and it made the "possibly_answered" state unreachable for
   * exactly the case it describes.
   */
  const isStatusNotice = (r: ThreadRecord): boolean =>
    r.applied_list.length > 0 || (r.verdicts.length > 0 && r.verdicts.every((v) => v.verdict === "applied"));
  /**
   * A reply answers this question only when it is about the same patch. Anything later on another
   * patch of the series used to close it, so a question in patch 1/3 was "answered" by a reply
   * titled 3/3. A question that belongs to no numbered patch (one asked on the cover letter) needs
   * the same normalized subject instead.
   */
  const concernsSamePatch = (reply: ThreadRecord, question: ThreadRecord, questionOwnerIndex: number | null): boolean => {
    const replyOwnerIndex = patchOwnerOf(reply, patchIndex, cover)?.index ?? null;
    if (questionOwnerIndex !== null) return replyOwnerIndex === questionOwnerIndex;
    const clean = question.subject_info.clean.toLowerCase();
    return clean !== "" && reply.subject_info.clean.toLowerCase() === clean;
  };
  for (const r of records) {
    if (r.questions.length === 0 || r.message_id === null || r.subject_info.isForward) continue;
    const questionOwnerIndex = patchOwnerOf(r, patchIndex, cover)?.index ?? null;
    const answer = (repliesByParent.get(r.message_id) ?? [])
      .find((s) =>
        // A forward relays someone else's mail; it answers nothing.
        !s.subject_info.isForward
        && isLater(s, r)
        && askedBy(s) !== askedBy(r)
        && !isStatusNotice(s)
        && concernsSamePatch(s, r, questionOwnerIndex));
    if (answer) {
      for (const question of r.questions) {
        answeredQuestions.push({
          message_id: r.message_id,
          from: who(r),
          date: r.date,
          question,
          answered_by_message_id: answer.message_id,
          answered_by: who(answer),
          answered_date: answer.date
        });
      }
      continue;
    }

    const owner = patchOwnerOf(r, patchIndex, cover);
    let state: "open" | "possibly_answered" | "unknown";
    let evidence: string | null = null;
    if (!owner) {
      state = "unknown";
    } else if (owner.state === "applied" || owner.state === "possibly_applied") {
      state = "possibly_answered";
      evidence = owner.applied?.source_message_id ?? null;
    } else {
      state = "open";
    }
    for (const question of r.questions) {
      openQuestions.push({
        message_id: r.message_id,
        from: who(r),
        date: r.date,
        question,
        state,
        evidence_message_id: evidence
      });
    }
  }

  if (records.some((r) => r.body_undecodable)) notes.push("some message bodies were withheld as undecodable");

  return {
    message_id: rootMessageId,
    subject: first?.subject ?? null,
    message_count: records.length,
    first_post: first ? { message_id: first.message_id, from: who(first), date: first.date } : null,
    last_message: last ? { message_id: last.message_id, from: who(last), date: last.date } : null,
    archive_first: archiveFirst ? { message_id: archiveFirst.message_id, from: who(archiveFirst), date: archiveFirst.date } : null,
    archive_last: archiveLast ? { message_id: archiveLast.message_id, from: who(archiveLast), date: archiveLast.date } : null,
    participants: participants.slice(0, SUMMARY_LIMITS.participants),
    participants_truncated: participants.length > SUMMARY_LIMITS.participants,
    series: series.is_series
      ? { version: series.version, total: series.total, cover_message_id: series.cover_letter?.message_id ?? null }
      : null,
    timeline: timelineAll.slice(0, SUMMARY_LIMITS.timeline),
    timeline_truncated: timelineAll.length > SUMMARY_LIMITS.timeline,
    decisions: decisionsAll.slice(0, SUMMARY_LIMITS.decisions),
    decisions_truncated: decisionsAll.length > SUMMARY_LIMITS.decisions,
    open_questions: openQuestions.slice(0, SUMMARY_LIMITS.questions),
    open_questions_truncated: openQuestions.length > SUMMARY_LIMITS.questions,
    answered_questions: answeredQuestions.slice(0, SUMMARY_LIMITS.questions),
    answered_questions_truncated: answeredQuestions.length > SUMMARY_LIMITS.questions,
    notes
  };
}
