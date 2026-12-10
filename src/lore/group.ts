import type { LoreSearchItem } from "./types";
import { parseSubject } from "./records";

export interface SearchThreadGroup {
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
 * Group search hits by normalized subject. lore's Atom feed does not carry a thread ID, so this is
 * an approximation: different threads with the same subject are merged, and replies that use a
 * different subject are not joined. Every hit stays in its group; nothing is dropped.
 */
export function groupBySubject(items: LoreSearchItem[]): SearchThreadGroup[] {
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
