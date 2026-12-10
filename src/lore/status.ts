import type { SeriesResult, PatchView } from "./series";
import type { ThreadRecord, Trailer } from "./records";

export type PatchState =
  | "applied"
  | "possibly_applied"
  | "queued"
  | "rejected"
  | "changes_requested"
  | "withdrawn"
  | "superseded"
  | "under_review"
  | "posted"
  | "unknown";

/** How a message was tied to this patch. Series-wide replies never count as direct evidence. */
export type Attribution = "direct_reply" | "subject_match" | "series_reply";

export interface StatusEvidence {
  state: PatchState;
  attribution: Attribution;
  message_id: string | null;
  from: string;
  date: string | null;
  line: string;
  commit: string | null;
  branch: string | null;
}

export interface ReviewTag {
  name: string;
  value: string;
  message_id: string | null;
}

export interface PatchStatus {
  index: number | null;
  version: number | null;
  subject: string | null;
  message_id: string | null;
  /** Most decisive state (first in the priority order below). */
  state: PatchState;
  /** Every state supported by evidence. */
  states: PatchState[];
  applied: { commit: string | null; branch: string | null; source_message_id: string | null } | null;
  reviews: ReviewTag[];
  superseded_by: string | null;
  evidence: StatusEvidence[];
  notes: string[];
}

/** Priority when several states apply. Applied outranks queued, which outranks a rejection. */
const PRIORITY: PatchState[] = [
  "applied", "queued", "possibly_applied", "rejected", "changes_requested", "withdrawn", "superseded", "under_review", "posted"
];

function attributionOf(
  record: ThreadRecord,
  patch: PatchView,
  patchRecord: ThreadRecord,
  cover: ThreadRecord | null
): Attribution | "ambiguous" | null {
  if (record.in_reply_to !== null && record.in_reply_to === patchRecord.message_id) return "direct_reply";
  const mentionsOthers = record.mentioned_patch_numbers.some((n) => n !== patch.index);
  const sameSubject = record.subject_info.clean.length > 0 && record.subject_info.clean === patchRecord.subject_info.clean;
  if (sameSubject && !mentionsOthers) return "subject_match";
  if (cover && record.in_reply_to === cover.message_id) return mentionsOthers ? "ambiguous" : "series_reply";
  return null;
}

export interface StatusReport {
  patches: PatchStatus[];
  /**
   * Series-wide replies that name several patches. They cannot be attributed to one patch, so they
   * never change a patch's state; they only give the series-level states below. One entry per message.
   */
  series_evidence: StatusEvidence[];
  /** States supported by series_evidence. "applied" from a series-wide reply is reported as possibly_applied. */
  series_states: PatchState[];
}

export function patchStatusesOf(
  records: ThreadRecord[],
  series: SeriesResult,
  cover: ThreadRecord | null
): StatusReport {
  const byMid = new Map(records.filter((r) => r.message_id).map((r) => [r.message_id!, r]));
  const others = records.filter((r) => !r.subject_info.isPatch);
  const series_patches = series.patches;

  const series_evidence: StatusEvidence[] = [];
  const seriesKeys = new Set<string>();
  const patches: PatchStatus[] = series_patches.map((patch): PatchStatus => {
    const patchRecord = patch.message_id ? byMid.get(patch.message_id) ?? null : null;
    const evidence: StatusEvidence[] = [];
    const reviews: ReviewTag[] = [];
    const notes: string[] = [];

    if (!patchRecord) {
      return {
        index: patch.index, version: patch.version, subject: patch.subject, message_id: patch.message_id,
        state: "unknown" as const, states: ["unknown"] as PatchState[], applied: null, reviews, superseded_by: null, evidence,
        notes: ["patch message not found in the thread"]
      };
    }

    // Replies (non-patch messages) that talk about this patch.
    for (const reply of others) {
      const attribution = attributionOf(reply, patch, patchRecord, cover);
      if (attribution === null) continue;
      if (attribution === "ambiguous") {
        // Named several patches: report once at series level, never as evidence for this patch.
        for (const hit of reply.verdicts) {
          const key = `${reply.message_id}|${hit.verdict}|${hit.line}`;
          if (seriesKeys.has(key)) continue;
          seriesKeys.add(key);
          series_evidence.push({
            state: hit.verdict === "applied" ? "possibly_applied" : hit.verdict,
            attribution: "series_reply",
            message_id: reply.message_id,
            from: reply.from_email || reply.from_name,
            date: reply.date,
            line: hit.line,
            commit: hit.commit,
            branch: hit.branch
          });
        }
        continue;
      }
      const from = reply.from_email || reply.from_name;
      for (const trailer of reply.trailers.filter((t: Trailer) => /^(Reviewed-by|Acked-by|Tested-by)$/.test(t.name))) {
        if (attribution === "series_reply") continue; // series-wide tags do not identify a patch
        reviews.push({ name: trailer.name, value: trailer.value, message_id: reply.message_id });
      }
      for (const hit of reply.verdicts) {
        evidence.push({
          state: hit.verdict === "changes_requested" ? "changes_requested" : hit.verdict === "applied" && attribution === "series_reply" ? "possibly_applied" : hit.verdict,
          attribution,
          message_id: reply.message_id,
          from,
          date: reply.date,
          line: hit.line,
          commit: hit.commit,
          branch: hit.branch
        });
      }
    }

    // Superseded: a later version of the same patch (same index and total) exists in the thread.
    const newer = records.find((r) =>
      r.subject_info.isPatch && r.subject_info.index === patch.index &&
      r.subject_info.index !== null &&
      (r.subject_info.version ?? 0) > (patch.version ?? 0)
    );
    const supersededBy = newer?.message_id ?? null;

    const states = new Set<PatchState>();
    for (const e of evidence) states.add(e.state);
    if (supersededBy) states.add("superseded");
    if (reviews.length > 0) states.add("under_review");
    if (states.size === 0) states.add("posted");

    const appliedEvidence = evidence.find((e) => e.state === "applied") ?? evidence.find((e) => e.state === "possibly_applied") ?? null;
    const applied = appliedEvidence && (appliedEvidence.state === "applied" || appliedEvidence.state === "possibly_applied")
      ? {
          commit: evidence.find((e) => e.commit)?.commit ?? null,
          branch: evidence.find((e) => e.branch)?.branch ?? null,
          source_message_id: appliedEvidence.message_id
        }
      : null;

    const state = PRIORITY.find((s) => states.has(s)) ?? "unknown";
    return {
      index: patch.index,
      version: patch.version,
      subject: patch.subject,
      message_id: patch.message_id,
      state,
      states: PRIORITY.filter((s) => states.has(s)),
      applied,
      reviews,
      superseded_by: supersededBy,
      evidence,
      notes
    };
  });
  const series_states = [...new Set(series_evidence.map((e) => e.state))]
    .sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b));
  return { patches, series_evidence, series_states };
}
