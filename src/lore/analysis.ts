import { LoreError } from "./types.ts";
import { parseSubject } from "./records.ts";
import type { ThreadRecord } from "./records.ts";
import { buildSeries, type SeriesResult } from "./series.ts";
import { patchStatusesOf, type PatchStatus, type SeriesReview, type StatusEvidence } from "./status.ts";
import { summarizeThread, type ThreadSummary } from "./summary.ts";

/**
 * The tool-level composition: every function here takes the thread records and a Message-ID and returns
 * what the MCP tool returns. The series is built once and passed on as the single source of identity.
 */

/**
 * One record per Message-ID, keeping the first archive position. The same mail is often archived once per
 * list it went to; that is one message for series, status and summary, while paging still uses positions.
 */
export function uniqueRecords(records: ThreadRecord[]): ThreadRecord[] {
  const seen = new Set<string>();
  return records.filter((r) => {
    if (r.message_id === null) return true;
    if (seen.has(r.message_id)) return false;
    seen.add(r.message_id);
    return true;
  });
}

/** The series of a message, from distinct messages. Every tool that reports a series goes through here. */
export function seriesResult(allRecords: ThreadRecord[], messageId: string | null): SeriesResult {
  const records = uniqueRecords(allRecords);
  return buildSeries(records, messageId);
}

export function findTarget(records: ThreadRecord[], messageId: string): ThreadRecord | null {
  return records.find((r) => r.message_id === messageId) ?? null;
}

/**
 * The series a reply belongs to: the patches it directly links to (In-Reply-To or References). If those
 * patches resolve to exactly one series, that series is used; otherwise no series is claimed.
 */
export function seriesOfReply(records: ThreadRecord[], target: ThreadRecord | null): SeriesResult {
  if (!target) return buildSeries([], null);
  const links = new Set<string>([...target.references, ...(target.in_reply_to ? [target.in_reply_to] : [])]);
  const anchors = records.filter((r) => r.subject_info.isPatch && r.message_id !== null && links.has(r.message_id));
  const built = anchors.map((a) => seriesResult(records, a.message_id!)).filter((s) => s.is_series);
  const keys = new Set(built.map((s) => `${s.cover_letter?.message_id ?? "-"}|${s.patches.map((p) => p.message_id).join(",")}`));
  return keys.size === 1 ? built[0]! : buildSeries([], null);
}

/**
 * The series posting a resend corresponds to. Numbered patches match by number; unnumbered ones (a single
 * "[PATCH] title") match by version and title, since they have no number.
 */
export function findPostingFor(patches: PatchStatus[], target: ThreadRecord): PatchStatus | null {
  const index = target.subject_info.index;
  if (index !== null) return patches.find((s) => s.index === index) ?? null;
  const clean = target.subject_info.clean.toLowerCase();
  const version = target.subject_info.version;
  return patches.find((s) =>
    s.index === null && s.version === version && s.subject !== null &&
    parseSubject(s.subject).clean.toLowerCase() === clean
  ) ?? null;
}

export interface PatchStatusResult {
  message_id: string;
  /** True when the requested message is a later posting (resend) of a patch; the status is the series' posting. */
  requested_is_later_posting: boolean;
  /** The patch the status is about: the requested message, or the series posting with the same number. */
  status_message_id: string | null;
  series: { version: number | null; total: number | null; is_series: boolean; cover_message_id: string | null; notes: string[] };
  target: PatchStatus | null;
  patches: PatchStatus[];
  series_states: string[];
  series_evidence: StatusEvidence[];
  series_reviews: SeriesReview[];
}

export function patchStatusResult(allRecords: ThreadRecord[], messageId: string): PatchStatusResult {
  const records = uniqueRecords(allRecords);
  const target = findTarget(records, messageId);
  if (!target || !target.subject_info.isPatch) {
    throw new LoreError("the message is not a [PATCH] message in its thread", { kind: "invalid_input" });
  }
  // A series keeps one posting per patch number (the first). Asking about a later posting (a resend) reports the
  // series' posting for that number, and says so, instead of returning nothing.
  const series = seriesResult(records, messageId);
  const report = patchStatusesOf(records, series);
  const direct = report.patches.find((s) => s.message_id === messageId) ?? null;
  const posting = direct ?? findPostingFor(report.patches, target) ?? null;
  // The fallback matches a numbered patch by its number, and the number is all a shrunk series or a
  // retitled resend shares. Say so instead of handing back another patch's status as if it were this
  // message's.
  const notes = [...series.notes];
  if (direct === null && posting !== null && posting.subject !== null
    && parseSubject(posting.subject).clean.toLowerCase() !== target.subject_info.clean.toLowerCase()) {
    notes.push(
      `the requested posting is not the one reported: it has patch number ${posting.index ?? "none"} but a different ` +
      `title ("${posting.subject}"); the status describes that posting, and replies to the requested one are not counted`
    );
  }
  return {
    message_id: messageId,
    requested_is_later_posting: direct === null && posting !== null,
    status_message_id: posting?.message_id ?? null,
    series: {
      version: series.version,
      total: series.total,
      is_series: series.is_series,
      cover_message_id: series.cover_letter?.message_id ?? null,
      notes
    },
    target: posting,
    patches: report.patches,
    series_states: report.series_states,
    series_evidence: report.series_evidence,
    series_reviews: report.series_reviews
  };
}

export function summaryResult(allRecords: ThreadRecord[], messageId: string): ThreadSummary {
  const records = uniqueRecords(allRecords);
  const target = findTarget(records, messageId);
  const series = target && target.subject_info.isPatch ? seriesResult(records, messageId) : seriesOfReply(records, target);
  const statuses = series.is_series ? patchStatusesOf(records, series).patches : [];
  return summarizeThread(records, series, messageId, statuses);
}
