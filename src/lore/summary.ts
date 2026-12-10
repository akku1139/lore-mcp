import type { ThreadRecord } from "./records";
import type { SeriesResult } from "./series";

export const SUMMARY_LIMITS = { timeline: 200, participants: 50, decisions: 50, questions: 30 } as const;

export type TimelineKind = "cover" | "patch" | "review" | "decision" | "question" | "reply";

export interface ThreadSummary {
  message_id: string | null;
  subject: string | null;
  message_count: number;
  first_post: { message_id: string | null; from: string; date: string | null } | null;
  last_message: { message_id: string | null; from: string; date: string | null } | null;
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
    /** "open": no later reply. "possibly_answered": a later message from someone else decides or names the asker. */
    state: "open" | "possibly_answered";
    evidence_message_id: string | null;
  }>;
  open_questions_truncated: boolean;
  notes: string[];
}

function who(r: ThreadRecord): string {
  return r.from_email || r.from_name;
}

function mentionsPerson(lines: string[], asker: ThreadRecord): boolean {
  const text = lines.join("\n").toLowerCase();
  if (asker.from_email && text.includes(asker.from_email.toLowerCase())) return true;
  return asker.from_name.length > 3 && text.includes(asker.from_name.toLowerCase());
}

function kindOf(r: ThreadRecord): TimelineKind {
  if (r.subject_info.isPatch && r.subject_info.index === 0) return "cover";
  if (r.subject_info.isPatch) return "patch";
  if (r.trailers.some((t) => /^(Reviewed-by|Acked-by|Tested-by)$/.test(t.name))) return "review";
  if (r.verdicts.length > 0) return "decision";
  if (r.questions.length > 0) return "question";
  return "reply";
}

/**
 * Summarise a thread from its parsed records (archive order). Nothing is inferred beyond what the
 * messages state; every decision and open question carries the Message-ID it came from.
 */
export function summarizeThread(records: ThreadRecord[], series: SeriesResult, rootMessageId: string | null): ThreadSummary {
  const notes: string[] = [];
  const first = records[0] ?? null;
  const last = records[records.length - 1] ?? null;

  const counts = new Map<string, { email: string; name: string; messages: number }>();
  for (const r of records) {
    const key = (r.from_email || r.from_name).toLowerCase();
    if (!key) continue;
    const entry = counts.get(key) ?? { email: r.from_email, name: r.from_name, messages: 0 };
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

  const decisionsAll = records.flatMap((r) =>
    r.verdicts.map((v) => ({
      verdict: v.verdict,
      message_id: r.message_id,
      from: who(r),
      date: r.date,
      line: v.line,
      commit: v.commit,
      branch: v.branch
    }))
  );

  // A direct reply from someone else closes a question. Without one, a later message from someone
  // else that records a decision, or that names the asker, makes it "possibly_answered": the
  // answer often sits on the patch rather than in a reply (b4 "Applied, thanks!" does this).
  const openQuestions: ThreadSummary["open_questions"] = [];
  for (const r of records) {
    if (r.questions.length === 0 || r.message_id === null) continue;
    const later = records.filter((s) => s.index > r.index && s.from_email !== r.from_email);
    if (later.some((s) => s.in_reply_to === r.message_id)) continue;
    const decider = later.find((s) => s.verdicts.length > 0) ?? null;
    const namer = later.find((s) => mentionsPerson(s.own_lines, r)) ?? null;
    const evidence = decider ?? namer;
    for (const question of r.questions) {
      openQuestions.push({
        message_id: r.message_id,
        from: who(r),
        date: r.date,
        question,
        state: evidence ? "possibly_answered" : "open",
        evidence_message_id: evidence?.message_id ?? null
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
    notes
  };
}
