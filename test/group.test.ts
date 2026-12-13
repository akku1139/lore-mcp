import { describe, expect, it } from "./harness.ts";
import { groupBySubject } from "../src/lore/group.ts";
import type { LoreSearchItem } from "../src/lore/types.ts";

const item = (subject: string, id: string, updated: string): LoreSearchItem => ({
  subject, author: "a", email: "a@x", updated, link: `https://lore.kernel.org/all/${id}/`, id, message_id: id, snippet: ""
});

describe("search grouping by normalized subject", () => {
  it("merges replies and patch tags into one group and keeps every hit", () => {
    const groups = groupBySubject([
      item("[PATCH v2 1/3] foo: fix", "p1", "2026-12-01T00:00:00Z"),
      item("Re: [PATCH v2 1/3] foo: fix", "r1", "2026-12-02T00:00:00Z"),
      item("[PATCH v2 2/3] bar", "p2", "2026-12-03T00:00:00Z")
    ]);
    expect(groups).toHaveLength(2);
    const foo = groups.find((g) => g.key === "foo: fix")!;
    expect(foo.count).toBe(2);
    expect(foo.representative_message_id).toBe("p1");
    expect(foo.latest_message_id).toBe("r1");
    expect(foo.members).toEqual(["p1", "r1"]);
    expect(groups[0]!.key).toBe("bar");
  });
});

describe("lore_search grouping shape", () => {
  it("adds groups (not threads) and names the grouping honestly", async () => {
    const { groupedSearchResult, GROUPING_NOTE } = await import("../src/lore/group.ts");
    const result = groupedSearchResult({
      list: "linux-mediatek", query: "clk", offset: 0, limit: 10, total: null, count: 2,
      has_more: false, next_offset: null, duplicates_removed: 0,
      items: [item("[PATCH v2] clk: fix", "p1", "2026-12-01T00:00:00Z"), item("Re: [PATCH v2] clk: fix", "r1", "2026-12-02T00:00:00Z")]
    });
    expect(result.groups).toHaveLength(1);
    expect(result.groups![0]!.members).toEqual(["p1", "r1"]);
    expect(result).not.toHaveProperty("threads");
    expect(result.grouping).toBe(GROUPING_NOTE);
    expect(result.grouping).toMatch(/no thread id/);
    expect(result.items).toHaveLength(2); // the ungrouped hits stay, nothing is dropped
  });
});
