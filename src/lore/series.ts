import { truncationNote } from "./records.ts";
import type { ThreadRecord, Trailer } from "./records.ts";

export interface PatchView {
  /** null when the subject has no n/m numbering. */
  index: number | null;
  total: number | null;
  version: number | null;
  subject: string | null;
  message_id: string | null;
  from: { name: string; email: string };
  date: string | null;
  /** Trailers written in the patch itself (Signed-off-by, Link, Fixes, Cc, ...). */
  trailers: Trailer[];
}

export interface Evidence {
  value: string;
  source_message_id: string | null;
}

export interface SeriesResult {
  target_message_id: string | null;
  is_series: boolean;
  version: number | null;
  total: number | null;
  cover_letter: {
    message_id: string | null;
    subject: string | null;
    from: { name: string; email: string };
    date: string | null;
    trailers: Trailer[];
    changelog: string | null;
    diffstat: { files: string[]; summary: string | null } | null;
  } | null;
  patches: PatchView[];
  missing_patch_indices: number[];
  base_commit: Evidence | null;
  prerequisites: Array<{ kind: "patch-id" | "message-id"; value: string; source_message_id: string | null }>;
  other_versions: Array<{ version: number; patch_count: number; cover_message_id: string | null }>;
  notes: string[];
}

const BASE_COMMIT_RE = /^\s*base-commit:\s*([0-9a-f]{7,40})\b/i;
const PREREQ_PATCH_RE = /^\s*prerequisite-patch-id:\s*([0-9a-f]{40})\b/i;
const PREREQ_MID_RE = /^\s*prerequisite-message-id:\s*<?([^\s>]+)>?/i;
const CHANGELOG_HEAD_RE = /^\s*(changes?\s+(in|since|from)\b.*|changelog\b.*|v\d+\s*(->|→).*)$/i;
const DIFFSTAT_FILE_RE = /^\s*\S.*\|\s+\d+/;
const DIFFSTAT_SUMMARY_RE = /\d+\s+files?\s+changed/i;

function firstMatch(lines: string[], re: RegExp): { value: string; line: string } | null {
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return { value: m[1]!, line };
  }
  return null;
}

function changelogOf(lines: string[]): string | null {
  const start = lines.findIndex((l) => CHANGELOG_HEAD_RE.test(l));
  if (start === -1) return null;
  const out: string[] = [];
  for (let i = start; i < lines.length && out.length < 25; i += 1) {
    const line = lines[i]!;
    if (/^---\s*$/.test(line) && out.length > 0) break;
    out.push(line.trimEnd());
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text.slice(0, 2_000) || null;
}

function diffstatOf(lines: string[]): { files: string[]; summary: string | null } | null {
  const files = lines.filter((l) => DIFFSTAT_FILE_RE.test(l)).map((l) => l.trim()).slice(0, 50);
  const summary = lines.find((l) => DIFFSTAT_SUMMARY_RE.test(l))?.trim() ?? null;
  if (files.length === 0 && summary === null) return null;
  return { files, summary };
}

function patchView(record: ThreadRecord): PatchView {
  return {
    index: record.subject_info.index,
    total: record.subject_info.total,
    version: record.subject_info.version,
    subject: record.subject,
    message_id: record.message_id,
    from: { name: record.author_name, email: record.author_email },
    date: record.date,
    trailers: record.trailers
  };
}

/**
 * Build the series that `target` belongs to. Only messages whose subject carries a [PATCH vN n/m]
 * tag with the same version are treated as part of the series; anything else is reported in notes.
 */
export function buildSeries(records: ThreadRecord[], targetMessageId: string | null): SeriesResult {
  const target = targetMessageId
    ? records.find((r) => r.message_id === targetMessageId) ?? null
    : null;
  const empty = (notes: string[]): SeriesResult => ({
    target_message_id: targetMessageId,
    is_series: false,
    version: null,
    total: null,
    cover_letter: null,
    patches: [],
    missing_patch_indices: [],
    base_commit: null,
    prerequisites: [],
    other_versions: [],
    notes
  });

  if (!target) return empty(["target message is not part of this thread"]);
  if (!target.subject_info.isPatch) return empty(["target message subject has no [PATCH] tag"]);

  const version = target.subject_info.version;
  const patchRecords = records.filter((r) => r.subject_info.isPatch);
  const sameVersion = patchRecords.filter((r) => r.subject_info.version === version);
  // The size is what the target says it is. Borrowing it from any other posting of the same version
  // made an unrelated "[PATCH] foo" adopt a stranger's "1/5", and that number then drove
  // missing_patch_indices, the "patches not found" note and the total a withdrawal has to match.
  const total = target.subject_info.total ?? null;

  const notes: string[] = [];
  const truncated = truncationNote(records);
  if (truncated) notes.push(truncated);

  // Postings of this version reachable from `root` through In-Reply-To / References (root included).
  const linkedFrom = (root: string): Set<string> => {
    const members = new Set<string>([root]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of sameVersion) {
        if (r.message_id === null || members.has(r.message_id)) continue;
        const links = [r.in_reply_to, ...r.references].filter((l): l is string => l !== null);
        if (links.some((l) => members.has(l))) {
          members.add(r.message_id);
          grew = true;
        }
      }
    }
    return members;
  };

  // The cover letter of the target's series is the one the target is linked to. A thread can hold several
  // series of the same version, so the first cover letter is never adopted by default.
  const covers = sameVersion.filter((r) => r.subject_info.index === 0 && r.message_id !== null);
  let cover: ThreadRecord | null = null;
  let linkedToCovers = 0;
  if (target.subject_info.index === 0) {
    cover = target;
  } else {
    const linked = covers.filter((c) => linkedFrom(c.message_id!).has(target.message_id!));
    linkedToCovers = linked.length;
    if (linked.length === 1) {
      cover = linked[0]!;
    } else if (linked.length > 1) {
      // Linked to several covers (shared References chain): which series it belongs to is not decidable.
      cover = null;
      notes.push(`the target is linked to ${linked.length} cover letters of v${version}; the series is ambiguous and no cover letter is chosen`);
    } else if (covers.length === 1) {
      cover = covers[0]!; // the only cover in the thread, target unlinked
    }
  }

  const pool = ((): ThreadRecord[] => {
    if (cover && cover.message_id) {
      const members = linkedFrom(cover.message_id);
      // No posting links to this cover (e.g. sent with --no-thread): linkage tells us nothing, so use them all.
      if (members.size === 1) return sameVersion.filter((r) => r.subject_info.index !== 0);
      const outside = sameVersion.filter((r) =>
        r.subject_info.index !== 0 && (r.message_id === null || !members.has(r.message_id))
      );
      if (outside.length > 0) {
        notes.push(
          `${outside.length} posting(s) of v${version} are not linked to this cover letter and are not part of this series` +
          ` (patch numbers ${outside.map((r) => r.subject_info.index ?? "?").join(", ")})`
        );
      }
      return sameVersion.filter((r) => r.subject_info.index !== 0 && r.message_id !== null && members.has(r.message_id));
    }
    if (covers.length === 0) {
      // No cover letter at all: the postings of this version are the series.
      return sameVersion.filter((r) => r.subject_info.index !== 0);
    }
    // Several cover letters, none linked to the target: the series cannot be determined from links alone.
    if (linkedToCovers === 0) {
      notes.push(
        `${covers.length} cover letters of v${version} are in this thread and the target is not linked to any of them; ` +
        "the series cannot be identified, so only postings linked to the target are listed"
      );
    }
    const reachable = linkedFrom(target.message_id!);
    return sameVersion.filter((r) => r.subject_info.index !== 0 && r.message_id !== null && reachable.has(r.message_id));
  })();

  // One entry per patch number: the first posting in archive order. Later postings with the same
  // number (resends, typo fixes) are counted in notes rather than listed twice.
  const firstByIndex = new Map<number | null, ThreadRecord>();
  const duplicates: number[] = [];
  for (const r of pool) {
    if (r.subject_info.index === 0) continue;
    const key = r.subject_info.index;
    if (firstByIndex.has(key)) {
      if (key !== null) duplicates.push(key);
    } else {
      firstByIndex.set(key, r);
    }
  }
  const patches = [...firstByIndex.values()].sort((a, b) =>
    (a.subject_info.index ?? 1) - (b.subject_info.index ?? 1) || a.index - b.index
  );
  if (duplicates.length > 0) notes.push(`patch numbers posted more than once (first posting used): ${[...new Set(duplicates)].join(", ")}`);

  const seen = new Set(patches.map((p) => p.subject_info.index));
  const missing: number[] = [];
  if (total !== null) {
    for (let i = 1; i <= total; i += 1) if (!seen.has(i)) missing.push(i);
  }

  if (!cover && total !== null && total > 1) notes.push("cover letter (0/N) not found in this thread; series metadata may be incomplete");
  if (missing.length > 0) notes.push(`patches not found in this thread: ${missing.join(", ")}`);

  const coverLines = cover?.own_lines ?? [];
  const patchLines = patches.flatMap((p) => p.own_lines);
  const baseFromCover = firstMatch(coverLines, BASE_COMMIT_RE);
  const baseFromPatch = baseFromCover ? null : firstMatch(patchLines, BASE_COMMIT_RE);
  const baseSource = baseFromCover ?? baseFromPatch;
  const baseRecord = baseFromCover ? cover : patches.find((p) => p.own_lines.some((l) => BASE_COMMIT_RE.test(l))) ?? null;

  const prerequisites: SeriesResult["prerequisites"] = [];
  for (const record of [cover, ...patches]) {
    if (!record) continue;
    for (const line of record.own_lines) {
      const p = PREREQ_PATCH_RE.exec(line);
      if (p) prerequisites.push({ kind: "patch-id", value: p[1]!, source_message_id: record.message_id });
      const m = PREREQ_MID_RE.exec(line);
      if (m) prerequisites.push({ kind: "message-id", value: m[1]!, source_message_id: record.message_id });
    }
  }

  const others = new Map<number, { patch_count: number; cover_message_id: string | null }>();
  // Only postings that can be a revision of *this* series: same normalized title (the usual v1 -> v2
  // resend), or linked into the series' thread. Counting every [PATCH] of the thread reported an
  // unrelated driver's posting as another version of this one.
  const family = target.subject_info.clean.toLowerCase();
  const seriesMembers = new Set<string>();
  for (const record of [cover, ...patches]) if (record?.message_id) seriesMembers.add(record.message_id);
  const isFamily = (record: ThreadRecord): boolean =>
    (family !== "" && record.subject_info.clean.toLowerCase() === family)
    || [record.in_reply_to, ...record.references].some((link) => link !== null && seriesMembers.has(link));
  for (const record of patchRecords) {
    const v = record.subject_info.version;
    if (v === null || v === version) continue;
    if (!isFamily(record)) continue;
    const entry = others.get(v) ?? { patch_count: 0, cover_message_id: null };
    if (record.subject_info.index === 0) entry.cover_message_id = record.message_id;
    else entry.patch_count += 1;
    others.set(v, entry);
  }

  return {
    target_message_id: targetMessageId,
    is_series: true,
    version,
    total,
    cover_letter: cover
      ? {
          message_id: cover.message_id,
          subject: cover.subject,
          from: { name: cover.author_name, email: cover.author_email },
          date: cover.date,
          trailers: cover.trailers,
          changelog: changelogOf(coverLines),
          diffstat: diffstatOf(coverLines)
        }
      : null,
    patches: patches.map(patchView),
    missing_patch_indices: missing,
    base_commit: baseSource && baseRecord
      ? { value: baseSource.value, source_message_id: baseRecord.message_id }
      : null,
    prerequisites,
    other_versions: [...others.entries()]
      .sort(([a], [b]) => a - b)
      .map(([v, e]) => ({ version: v, ...e })),
    notes
  };
}
