import { describe, expect, it } from "vitest";
import { groupBySubject } from "../src/lore/group";
import type { LoreSearchItem } from "../src/lore/types";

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
