import { describe, expect, it } from "./harness.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { threadFixture } from "./fixtures.ts";

describe("19-patch series with replies to [PATCH v1 02/19] (real thread)", () => {
  it("reports whether the duplicate-posting warning is real", async () => {
    const msgs = await threadFixture("seth-19patch.mbox.gz");
    const records = msgs.map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "cover.1768822707.git.sethmcmail@pm.me");
    const postings = records.filter((r) => r.subject_info.isPatch && r.subject_info.index === 2);
    console.log("POSTINGS " + JSON.stringify(postings.map((r) => ({ idx: r.index, mid: r.message_id, subj: r.subject, isPatch: r.subject_info.isPatch, isReply: r.subject_info.isReply, v: r.subject_info.version, from: r.from_email }))));
    console.log("NOTES", JSON.stringify(series.notes), "total", series.total, "patches", series.patches.length);
    expect(series.total).toBe(19);
    // The discussion message that quotes "[PATCH v1 02/19]" is not a second posting.
    expect(series.notes.some((n) => /posted more than once/.test(n))).toBe(false);
    expect(series.patches.filter((p) => p.index === 2)).toHaveLength(1);
  });
});
