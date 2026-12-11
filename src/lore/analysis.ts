import { LoreError } from "./types";
import type { ThreadRecord } from "./records";
import { buildSeries, type SeriesResult } from "./series";
import { patchStatusesOf, type PatchStatus, type StatusEvidence } from "./status";
import { summarizeThread, type ThreadSummary } from "./summary";

/**
 * The tool-level composition: every function here takes the thread records and a Message-ID and returns
 * what the MCP tool returns. The series is built once and passed on as the single source of identity.
 */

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
  const built = anchors.map((a) => buildSeries(records, a.message_id!)).filter((s) => s.is_series);
  const keys = new Set(built.map((s) => `${s.cover_letter?.message_id ?? "-"}|${s.patches.map((p) => p.message_id).join(",")}`));
  return keys.size === 1 ? built[0]! : buildSeries([], null);
}

export interface PatchStatusResult {
  message_id: string;
  series: { version: number | null; total: number | null; is_series: boolean; cover_message_id: string | null; notes: string[] };
  target: PatchStatus | null;
  patches: PatchStatus[];
  series_states: string[];
  series_evidence: StatusEvidence[];
}

export function patchStatusResult(records: ThreadRecord[], messageId: string): PatchStatusResult {
  const target = findTarget(records, messageId);
  if (!target || !target.subject_info.isPatch) {
    throw new LoreError("the message is not a [PATCH] message in its thread", { kind: "invalid_input" });
  }
  const series = buildSeries(records, messageId);
  const report = patchStatusesOf(records, series);
  return {
    message_id: messageId,
    series: {
      version: series.version,
      total: series.total,
      is_series: series.is_series,
      cover_message_id: series.cover_letter?.message_id ?? null,
      notes: series.notes
    },
    target: report.patches.find((s) => s.message_id === messageId) ?? null,
    patches: report.patches,
    series_states: report.series_states,
    series_evidence: report.series_evidence
  };
}

export function summaryResult(records: ThreadRecord[], messageId: string): ThreadSummary {
  const target = findTarget(records, messageId);
  const series = target && target.subject_info.isPatch ? buildSeries(records, messageId) : seriesOfReply(records, target);
  const statuses = series.is_series ? patchStatusesOf(records, series).patches : [];
  return summarizeThread(records, series, messageId, statuses);
}
