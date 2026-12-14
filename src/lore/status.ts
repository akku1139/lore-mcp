import type { SeriesResult, PatchView } from "./series.ts";
import { parseSubject, patchNumbersIn, type ReviewReport, type ThreadRecord, type Trailer, type VerdictHit } from "./records.ts";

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

/**
 * How a message was tied to this patch:
 * - direct_reply / subject_match: a reply about this patch
 * - named_patch: the message names this patch by number ("withdraw patch 1/2")
 * - applied_list: a "[NN/TT] subject" line plus commit in an applied notice (matched by number and subject)
 * - series_reply: a series-wide reply (only ever used for series_evidence)
 */
export type Attribution = "direct_reply" | "subject_match" | "named_patch" | "applied_list" | "series_reply";

/** Normalise a subject for comparison: lower case, single spaces, no trailing dots. */
function subjectKey(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
}

/**
 * Exact match after normalisation only. Two different titles can share a long prefix ("... selftests: net:
 * run ..."), so a prefix match is not evidence; a mismatch makes the notice possibly_applied instead.
 */
function sameSubject(a: string, b: string): boolean {
  const x = subjectKey(a);
  const y = subjectKey(b);
  return x.length > 0 && x === y;
}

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
  /** "trailer" is a Reviewed-by / Acked-by / Tested-by line; "ai_review" is an automated review. */
  kind?: "trailer" | "ai_review";
  /** For an ai_review: what the bot reported, by severity. */
  severities?: { critical: number; high: number; medium: number; low: number };
  /** True for an explicit zero-finding completion; recorded as history, not an open review state. */
  clean?: boolean;
}

/**
 * An automated review of the whole series: a cover-letter / series-wide reply. It is kept separate
 * from the per-patch ReviewTag[] and from the verdict StatusEvidence[]. mentioned_patches are the
 * patch numbers the report names; they are references for display, NOT an attribution to those
 * patches, and they never create a per-patch review or move a patch's state.
 */
export interface SeriesReview {
  kind: "ai_review";
  message_id: string | null;
  from: string;
  date: string | null;
  name: string;
  value: string;
  severities?: { critical: number; high: number; medium: number; low: number };
  /** True for a zero-finding whole-series completion; recorded as history, not an open state. */
  clean?: boolean;
  mentioned_patches: number[];
  patch_total?: number | null;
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
  /**
   * true: an applied notice in the thread lists this patch; false: a notice exists but does not list it;
   * null: no applied notice with a per-patch list exists in the thread.
   */
  listed_in_applied_notice: boolean | null;
  reviews: ReviewTag[];
  superseded_by: string | null;
  evidence: StatusEvidence[];
  notes: string[];
}

/** Priority when several states apply. Applied outranks queued, which outranks a rejection. */
const PRIORITY: PatchState[] = [
  "applied", "queued", "possibly_applied", "rejected", "changes_requested", "withdrawn", "superseded", "under_review", "posted"
];

/**
 * A reply from an older version of the series (its subject says [PATCH v1] while the patch is v2) is
 * not evidence about this version. Replies without a version tag are kept.
 */
function isOtherVersion(record: ThreadRecord, patch: PatchView): boolean {
  const tag = record.subject_info.versionTag;
  return tag !== null && patch.version !== null && tag !== patch.version;
}

function attributionOf(
  record: ThreadRecord,
  patch: PatchView,
  patchRecord: ThreadRecord,
  cover: ThreadRecord | null
): Attribution | "ambiguous" | null {
  if (record.in_reply_to !== null && record.in_reply_to === patchRecord.message_id) return "direct_reply";
  // A verdict that says which patch it is about ("drop this patch") is never widened to the series,
  // even when the mail answers the cover or references it.
  const onePatchOnly = record.verdicts.some((v) => v.scope === "patch");
  // A rejection or withdrawal of the series applies to every patch, even if it names some of them.
  // It is series-wide when it answers the cover letter directly, or when it carries the cover's
  // subject and either links to the cover or says the verdict is about the series ("drop this
  // series"). The last part matters because a withdrawal is often a reply to a mail the archive
  // never received: its References hold only that missing Message-ID, so the link cannot be used,
  // while the text still says what it withdraws.
  if (cover && cover.message_id && !onePatchOnly) {
    const seriesVerdict = record.verdicts.find((v) => v.verdict === "rejected" || v.verdict === "withdrawn");
    if (seriesVerdict) {
      const direct = record.in_reply_to === cover.message_id;
      const sameSubjectAsCover = record.subject_info.clean.length > 0
        && record.subject_info.clean.toLowerCase() === cover.subject_info.clean.toLowerCase();
      const saysSeries = seriesVerdict.scope === "series";
      if (direct || (sameSubjectAsCover && (record.references.includes(cover.message_id) || saysSeries))) {
        return "series_reply";
      }
    }
  }
  const mentionsOthers = record.mentioned_patch_numbers.some((n) => n !== patch.index);
  const sameSubject = record.subject_info.clean.length > 0 && record.subject_info.clean === patchRecord.subject_info.clean;
  if (sameSubject && !mentionsOthers) return "subject_match";
  if (cover && record.in_reply_to === cover.message_id) {
    if (onePatchOnly) return mentionsOthers ? "ambiguous" : null;
    return mentionsOthers ? "ambiguous" : "series_reply";
  }
  return null;
}

/**
 * How one verdict reaches this patch. A verdict that states its own reach wins: "drop this series"
 * is series-wide wherever the mail sits, and "drop this patch" is never widened to the series, not
 * even by answering the cover. Only a verdict that says nothing about its reach is placed by the
 * mail's position in the thread.
 */
function attributionOfVerdict(
  record: ThreadRecord,
  verdict: VerdictHit,
  patch: PatchView,
  patchRecord: ThreadRecord,
  cover: ThreadRecord | null,
  /** True when the mail is part of this series (it answers or names one of its messages). */
  inSeries: (record: ThreadRecord) => boolean,
  /** How many patches this series has, when known: "patch 1/2" belongs to a two-patch series. */
  seriesTotal: number | null
): Attribution | "ambiguous" | null {
  const direct = record.in_reply_to !== null && record.in_reply_to === patchRecord.message_id;
  const mentionsOthers = record.mentioned_patch_numbers.some((n) => n !== patch.index);
  const sameSubject = record.subject_info.clean.length > 0 && record.subject_info.clean === patchRecord.subject_info.clean;
  const coverMid = cover?.message_id ?? null;
  const seriesVerdict = verdict.verdict === "rejected" || verdict.verdict === "withdrawn";

  // A verdict that names patches is about those patches - but only in the series the mail belongs
  // to, and only when the numbers are out of this series' total. A thread can hold two series of the
  // same version, each with a patch 1.
  if (verdict.patches !== undefined && verdict.patches.length > 0) {
    if (!inSeries(record)) return null;
    if (verdict.patchTotal !== undefined && seriesTotal !== null && verdict.patchTotal !== seriesTotal) return null;
    return patch.index !== null && verdict.patches.includes(patch.index) ? "named_patch" : null;
  }
  if (verdict.scope === "series") {
    return inSeries(record) ? "series_reply" : null;
  }
  if (verdict.scope === "patch") {
    if (direct) return "direct_reply";
    return sameSubject && !mentionsOthers ? "subject_match" : null;
  }

  if (direct) return "direct_reply";
  if (cover && coverMid && seriesVerdict) {
    const sameSubjectAsCover = record.subject_info.clean.length > 0
      && record.subject_info.clean.toLowerCase() === cover.subject_info.clean.toLowerCase();
    if (record.in_reply_to === coverMid || (sameSubjectAsCover && record.references.includes(coverMid))) {
      return "series_reply";
    }
  }
  if (sameSubject && !mentionsOthers) return "subject_match";
  if (coverMid && record.in_reply_to === coverMid) return mentionsOthers ? "ambiguous" : "series_reply";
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
  /** Series-wide (cover-level) automated reviews, one per message; never duplicated onto patches[].reviews. */
  series_reviews: SeriesReview[];
}

/**
 * Drop repeats of the same message. One mail delivered to two lists is archived twice with the same
 * Message-ID; it is one piece of evidence, not two.
 */
function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The one-line findings summary an AI review reports, shared by per-patch and series reviews. */
function aiReviewValue(report: ReviewReport): string {
  const { findings, severities } = report;
  return `${findings} finding${findings === 1 ? "" : "s"}: ` +
    `critical ${severities.critical}, high ${severities.high}, medium ${severities.medium}, low ${severities.low}`;
}

/**
 * Patch numbers named in prose ("Patches 1 and 3", "Patch 2 (..):"), unioned line by line with the
 * generic clause parser. Unlike the slash-only mentioned_patch_numbers attribution field, this also
 * reads the "Patch N" wording a series summary uses. Reference data for display only: never attribution.
 */
function proseMentionedPatches(lines: string[]): { indexes: number[]; total: number | null } {
  const indexes = new Set<number>();
  let total: number | null = null;
  for (const line of lines) {
    const found = patchNumbersIn(line);
    for (const n of found.indexes) indexes.add(n);
    if (total === null && found.total !== null) total = found.total;
  }
  // Ascending, not prose appearance order: the output contract must not depend on how a mail phrases
  // its list. The Set above is only a union of the per-line parser matches.
  return { indexes: [...indexes].sort((a, b) => a - b), total };
}

/** First non-empty author line of a message without a structured findings report (an aggregate mail). */
function headlineOf(lines: string[]): string {
  for (const line of lines) {
    const t = line.trim();
    if (t !== "") return t.length > 300 ? `${t.slice(0, 297)}...` : t;
  }
  return "Automated series review";
}

export function patchStatusesOf(records: ThreadRecord[], series: SeriesResult): StatusReport {
  // The series is the single source of identity: its cover letter is looked up by the Message-ID it
  // was built from, never re-chosen by version here.
  const coverMid = series.cover_letter?.message_id ?? null;
  const cover = coverMid ? records.find((r) => r.message_id === coverMid) ?? null : null;
  const byMid = new Map(records.filter((r) => r.message_id).map((r) => [r.message_id!, r]));
  // Forwards relay other people's mail; they are not evidence about a patch.
  const others = records.filter((r) => !r.subject_info.isPatch && !r.subject_info.isForward);
  const series_patches = series.patches;

  // A thread can hold several series of the same version, so "this series" has to be tied to the
  // series at hand: the mail must answer, reference, share a subject with, or name a patch of it.
  const memberIds = new Set<string>([
    ...series_patches.map((p) => p.message_id).filter((m): m is string => m !== null),
    ...(coverMid ? [coverMid] : [])
  ]);
  const memberSubjects = new Set<string>(
    [cover?.subject_info.clean ?? "", ...series_patches.map((p) => (p.subject ? parseSubject(p.subject).clean : ""))]
      .map((subject) => subject.toLowerCase())
      .filter((subject) => subject.length > 0)
  );
  // Membership is decided by linkage: the mail answers or references a message of this series.
  // A matching subject is a fallback for the one case with no link to follow - the mail answers a
  // message the archive never received, so its In-Reply-To names nothing we hold. It is only a
  // fallback: two series of the same version share their titles, so a subject alone cannot tell
  // them apart, and "please drop this series" answering one cover letter would otherwise withdraw
  // the patches of both. Mentioning "1/2" is not membership either (every two-patch series has a
  // patch 1), and neither is a link to a message that belongs to another series.
  const knownIds = new Set<string>();
  for (const candidate of records) {
    if (candidate.message_id !== null) knownIds.add(candidate.message_id);
  }
  const linkedOutside = (record: ThreadRecord): boolean =>
    [record.in_reply_to, ...record.references].some((id) => id !== null && !memberIds.has(id) && knownIds.has(id));
  const inSeries = (record: ThreadRecord): boolean =>
    (record.in_reply_to !== null && memberIds.has(record.in_reply_to))
    || record.references.some((ref) => memberIds.has(ref))
    || (!linkedOutside(record)
      && record.subject_info.clean.length > 0
      && memberSubjects.has(record.subject_info.clean.toLowerCase()));

  // Senders that already provide a structured per-patch AI review in this series. A cover-level summary
  // that carries no severity report of its own is only accepted as an AI series review when the same
  // reviewer identity is corroborated by one of these; a human cover reply, or a bot-named sender with
  // no structured review, is never promoted on the name alone.
  const corroboratedReviewers = new Set<string>();
  for (const r of others) {
    if (!r.review_report || !inSeries(r)) continue;
    if (coverMid !== null && r.in_reply_to === coverMid) continue; // cover-level, not a per-patch review
    const email = (r.author_email || r.from_email || "").toLowerCase();
    if (email) corroboratedReviewers.add(email);
  }

  const series_evidence: StatusEvidence[] = [];
  const seriesKeys = new Set<string>();
  // Series-wide AI reviews keyed by Message-ID: the per-patch loop sees a cover reply once per patch,
  // and a relay copy can repeat the same id, so both collapse to one entry.
  const seriesReviewReplies = new Map<string, { reply: ThreadRecord; report: ReviewReport | null }>();
  const patches: PatchStatus[] = series_patches.map((patch): PatchStatus => {
    const patchRecord = patch.message_id ? byMid.get(patch.message_id) ?? null : null;
    const evidence: StatusEvidence[] = [];
    const reviews: ReviewTag[] = [];
    const notes: string[] = [];

    if (!patchRecord) {
      return {
        index: patch.index, version: patch.version, subject: patch.subject, message_id: patch.message_id,
        state: "unknown" as const, states: ["unknown"] as PatchState[], applied: null, listed_in_applied_notice: null, reviews, superseded_by: null, evidence,
        notes: ["patch message not found in the thread"]
      };
    }

    // Replies (non-patch messages) that talk about this patch.
    for (const reply of others) {
      if (isOtherVersion(reply, patch)) continue;
      const from = reply.author_email || reply.author_name || reply.from_email || reply.from_name;
      // Trailers and automated reviews belong to the message, not to one verdict: they count when the
      // message talks about this patch rather than the series.
      const replyAttribution = attributionOf(reply, patch, patchRecord, cover);
      const concreteReview = replyAttribution !== null
        && replyAttribution !== "ambiguous"
        && replyAttribution !== "series_reply";
      if (concreteReview) {
        for (const trailer of reply.trailers.filter((t: Trailer) => /^(Reviewed-by|Acked-by|Tested-by)$/.test(t.name))) {
          reviews.push({ name: trailer.name, value: trailer.value, message_id: reply.message_id, kind: "trailer" });
        }
        // An automated review reports findings instead of a trailer. It is still a review of this
        // patch, and without it the patch looked untouched ("posted", reviews: []).
        if (reply.review_report) {
          const rep = reply.review_report;
          reviews.push({
            name: "AI review",
            value: rep.clean ? "no issues found" : aiReviewValue(rep),
            message_id: reply.message_id,
            kind: "ai_review",
            severities: rep.severities,
            ...(rep.clean ? { clean: true } : {})
          });
        }
      } else if (
        // A cover-letter / series-wide reply cannot be attributed to one patch. Series identity
        // (inSeries + cover/series_reply attribution) gates membership: the numbers a report names and
        // a shared subject are not membership, so another series' summary in the same thread
        // (attribution null, inSeries false) is never collected here.
        inSeries(reply) &&
        (replyAttribution === "series_reply" || replyAttribution === "ambiguous")
      ) {
        const ownReport = reply.review_report;
        const senderEmail = (reply.author_email || reply.from_email || "").toLowerCase();
        // A structured review is always accepted. A report-less series message is the reviewer's
        // aggregate summary only when the same identity is corroborated by a per-patch review AND it
        // is not an ordinary Q&A turn: sender identity alone also matches the reviewer's normal cover
        // questions, which must stay thread text rather than be promoted to an AI series review.
        const conversationalQuestion = ownReport === null && reply.questions.length > 0;
        const acceptAsReview = ownReport !== null
          || (corroboratedReviewers.has(senderEmail) && !conversationalQuestion);
        if (acceptAsReview) {
          seriesReviewReplies.set(reply.message_id ?? `#${reply.index}`, { reply, report: ownReport });
        }
      }
      // Each verdict is attributed on its own, so one mail can withdraw the series and change one
      // patch, and a verdict that names its scope is never overruled by another on the same line.
      for (const hit of reply.verdicts) {
        const attribution = attributionOfVerdict(reply, hit, patch, patchRecord, cover, inSeries, series.total);
        if (attribution === null) continue;
        if (attribution === "ambiguous") {
          const key = `${reply.message_id}|${hit.verdict}|${hit.line}`;
          if (seriesKeys.has(key)) continue;
          seriesKeys.add(key);
          series_evidence.push({
            state: hit.verdict === "applied" ? "possibly_applied" : hit.verdict,
            attribution: "series_reply",
            message_id: reply.message_id,
            from,
            date: reply.date,
            line: hit.line,
            commit: hit.commit,
            branch: hit.branch
          });
          continue;
        }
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

    // Applied notices with a "[NN/TT] subject" list: match each line to this patch by number and subject.
    const listed: boolean | null = (() => {
      // A forwarded notice relays someone else's list; it is not the maintainer's notice. A notice counts for
      // this series only when it is linked to the series' cover letter or one of its patches, so a notice for
      // another series of the same version (same numbers, same titles) cannot mark these patches applied.
      const members = new Set<string>([
        ...series.patches.map((p) => p.message_id).filter((m): m is string => m !== null),
        ...(coverMid ? [coverMid] : [])
      ]);
      const linkedToSeries = (r: ThreadRecord): boolean =>
        members.size === 0 || [r.in_reply_to, ...r.references].some((l) => l !== null && members.has(l));
      const notices = records.filter((r) =>
        r.applied_list.length > 0 && !r.subject_info.isForward && linkedToSeries(r)
      );
      if (notices.length === 0) return null;
      let found = false;
      for (const notice of notices) {
        if (isOtherVersion(notice, patch)) continue;
        for (const entry of notice.applied_list) {
          // An unnumbered patch is the only patch of its series, so it is "1/1" in the notice.
          const position = patch.index ?? (series.patches.length === 1 ? 1 : null);
          if (position === null || entry.index !== position) continue;
          if (entry.total !== null && series.total !== null && entry.total !== series.total) continue;
          const matches = sameSubject(entry.subject, patchRecord.subject_info.clean);
          // "Listed" means the notice names this patch in full: number and title. A number-only match is a
          // different patch that happens to share the number, and stays possibly_applied.
          if (matches) found = true;
          evidence.push({
            state: matches ? "applied" : "possibly_applied",
            attribution: "applied_list",
            message_id: notice.message_id,
            from: notice.author_email || notice.author_name || notice.from_email || notice.from_name,
            date: notice.date,
            line: `[${entry.index}/${entry.total}] ${entry.subject}`,
            commit: entry.commit,
            branch: entry.branch
          });
        }
      }
      return found;
    })();

    // Superseded: a later version of the same patch (same index and total) exists in the thread.
    // A newer version supersedes this patch only when it is the same series, re-posted: same patch number and
    // size, and from the same series. The series identity is the title family: the cover letter's when
    // the series has one, the mail's own otherwise - a single unnumbered patch is reposted without a
    // cover letter, and requiring one meant such a patch could never be superseded at all.
    const family = (cover?.subject_info.clean ?? patchRecord.subject_info.clean).toLowerCase();
    const newer = family === ""
      ? null
      : records
        .filter((r) => {
          if (!r.subject_info.isPatch || r.subject_info.index !== patch.index) return false;
          if ((r.subject_info.version ?? 0) <= (patch.version ?? 0)) return false;
          if (!(patch.total === null || r.subject_info.total === null || r.subject_info.total === patch.total)) return false;
          const newerCovers = records.filter((c) =>
            c.subject_info.index === 0 && c.subject_info.version === r.subject_info.version
          );
          // No cover letter for that revision: the same title family posted by the same author is the
          // only identity there is (someone else's "[PATCH] leds: fix one" is not a revision of this).
          if (newerCovers.length === 0) {
            return r.author_email.toLowerCase() === patchRecord.author_email.toLowerCase();
          }
          return newerCovers.some((c) =>
            c.message_id !== null
            && c.subject_info.clean.toLowerCase() === family
            && (r.references.includes(c.message_id) || r.in_reply_to === c.message_id)
          );
        })
        // Several newer revisions: name the newest, not the first one the archive happens to hold.
        .sort((a, b) => (b.subject_info.version ?? 0) - (a.subject_info.version ?? 0) || b.index - a.index)[0]
      ?? null;
    const supersededBy = newer?.message_id ?? null;

    const states = new Set<PatchState>();
    for (const e of evidence) states.add(e.state);
    if (supersededBy) states.add("superseded");
    // A zero-finding completion is review history, not an open/unresolved state; finding-bearing
    // reviews mark the patch active.
    if (reviews.some((rv) => !rv.clean)) states.add("under_review");
    if (states.size === 0) states.add("posted");

    // Prefer an applied record that carries its commit (the notice's own line) over a bare verdict.
    const appliedEvidence = evidence.find((e) => e.state === "applied" && e.commit)
      ?? evidence.find((e) => e.state === "applied")
      ?? evidence.find((e) => e.state === "possibly_applied")
      ?? null;
    const applied = appliedEvidence
      ? {
          // Commit and branch come from the same evidence as the applied state, never from another message.
          commit: appliedEvidence.commit,
          branch: appliedEvidence.branch,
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
      listed_in_applied_notice: listed,
      reviews: uniqueBy(reviews, (r) => `${r.kind ?? "trailer"}|${r.name}|${r.value}|${r.message_id}`),
      superseded_by: supersededBy,
      evidence: uniqueBy(evidence, (e) => `${e.message_id}|${e.state}|${e.line}`),
      notes
    };
  });
  const series_states = [...new Set(series_evidence.map((e) => e.state))]
    .sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b));
  const series_reviews: SeriesReview[] = [...seriesReviewReplies.values()].map(({ reply: r, report }) => {
    // Prose references ("Patches 1 and 3", "Patch 2") for display; never attribution or state input.
    const mentioned = proseMentionedPatches(r.own_lines);
    const value = report?.clean
      ? "no issues found"
      : report ? aiReviewValue(report) : headlineOf(r.own_lines);
    const entry: SeriesReview = {
      kind: "ai_review",
      message_id: r.message_id,
      from: r.author_email || r.author_name || r.from_email || r.from_name,
      date: r.date,
      name: r.author_name || r.from_name || "AI review",
      value,
      mentioned_patches: mentioned.indexes,
      ...(mentioned.total !== null ? { patch_total: mentioned.total } : {}),
      ...(report?.severities ? { severities: report.severities } : {}),
      ...(report?.clean ? { clean: true } : {})
    };
    return entry;
  });
  return { patches, series_evidence, series_states, series_reviews };
}
