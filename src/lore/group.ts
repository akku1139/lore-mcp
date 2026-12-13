import type { LoreSearchItem, LoreSearchResult } from "./types.ts";
import { parseSubject } from "./records.ts";

/** Says what `groups` is, in words a caller can repeat to a user without over-claiming. */
export const GROUPING_NOTE =
  "subject (normalized: patch tags and Re: folded, case ignored; approximate because lore's Atom " +
  "feed carries no thread id - equal subjects merge, a changed subject is not joined)";

export interface SubjectGroup {
  /** Normalized subject used as the grouping key. */
  key: string;
  subject: string;
  count: number;
  first_updated: string;
  last_updated: string;
  representative_message_id: string;
  latest_message_id: string;
  members: string[];
}

/**
 * Group search hits by normalized subject (patch tags and "Re:" folded, case ignored). This is a
 * subject grouping, not a thread grouping: lore's Atom feed carries no thread id, so different
 * threads that share a subject are merged, and a reply that changed the subject is not joined to
 * it. Every hit stays in exactly one group; nothing is dropped.
 */
export function groupBySubject(items: LoreSearchItem[]): SubjectGroup[] {
  const groups = new Map<string, LoreSearchItem[]>();
  for (const item of items) {
    const key = parseSubject(item.subject).clean.toLowerCase() || item.subject.toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => {
      const sorted = [...list].sort((a, b) => a.updated.localeCompare(b.updated));
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      return {
        key,
        subject: first.subject,
        count: list.length,
        first_updated: first.updated,
        last_updated: last.updated,
        representative_message_id: first.message_id,
        latest_message_id: last.message_id,
        members: sorted.map((i) => i.message_id)
      };
    })
    .sort((a, b) => b.last_updated.localeCompare(a.last_updated));
}

/** A search result with `groups` added. The only thing lore_search adds on top of the raw search. */
export function groupedSearchResult(result: LoreSearchResult): LoreSearchResult {
  return { ...result, grouping: GROUPING_NOTE, groups: groupBySubject(result.items) };
}
