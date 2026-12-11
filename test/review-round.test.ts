import { describe, expect, it } from "vitest";
import { normalizeMid, recordOf } from "../src/lore/records";
import { buildSeries } from "../src/lore/series";
import { patchStatusesOf } from "../src/lore/status";
import { summarizeThread } from "../src/lore/summary";
import type { ParsedLoreMessage } from "../src/lore/types";

const msg = (id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: "Dev", address: "dev@x" }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const verdictsOf = (body: string) => recordOf(0, msg("v@x", "Re: [PATCH net v4 2/5] x", body, "p@x")).verdicts.map((v) => v.verdict);

describe("negated status phrases", () => {
  it("'no changes requested' is not a request for changes (production false positive)", () => {
    expect(verdictsOf("Sorry for the late review, just one hint here (no changes requested):")).toEqual([]);
  });
  it("'not withdrawn' is not a withdrawal", () => {
    expect(verdictsOf("The series is not withdrawn, just reordered.")).toEqual([]);
  });
  it("a real request for changes still counts", () => {
    expect(verdictsOf("pw-bot: changes-requested")).toEqual(["changes_requested"]);
  });
});

describe("Message-ID tokens", () => {
  it("drops the comment that follows an In-Reply-To ID", () => {
    expect(normalizeMid('<20260309152013.565216-2-aleksey.oladko@virtuozzo.com> (Aleksei Oladko\'s message of "Mon, 9 Mar 2026 15:20:09 +0000")'))
      .toBe("20260309152013.565216-2-aleksey.oladko@virtuozzo.com");
  });
  it("keeps a plain ID and an angle-bracketed ID", () => {
    expect(normalizeMid("a@x")).toBe("a@x");
    expect(normalizeMid("<a@x>")).toBe("a@x");
  });
});

describe("Applied notice subject matching", () => {
  it("a title that only shares a long prefix is possibly_applied, not applied", () => {
    const p = msg("p2@x", "[PATCH 1/1] net: selftests: run reuseport in an isolated netns for the first time", "body", null, null);
    // An applied notice that is neither a reply to the patch nor a same-titled reply: only its [1/1] line
    // can attribute the patch, and the title differs, so it must not count as applied.
    const n = msg("n@x", "Applied to clk-next", "Applied, thanks!\n\n[1/1] net: selftests: run reuseport in an isolated netns\ncommit: " + "a".repeat(40));
    const records = [p, n].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p2@x"), null).patches[0]!;
    expect(report.state).toBe("possibly_applied");
  });
});

describe("two series of the same version in one thread", () => {
  const coverA = msg("ca@x", "[PATCH v2 0/2] clk: alpha", "cover A");
  const a1 = msg("a1@x", "[PATCH v2 1/2] clk: alpha one", "a one", "ca@x", "<ca@x>");
  const a2 = msg("a2@x", "[PATCH v2 2/2] clk: alpha two", "a two", "a1@x", "<ca@x> <a1@x>");
  const coverB = msg("cb@x", "[PATCH v2 0/2] gpio: beta", "cover B");
  const b1 = msg("b1@x", "[PATCH v2 1/2] gpio: beta one", "b one", "cb@x", "<cb@x>");
  const b2 = msg("b2@x", "[PATCH v2 2/2] gpio: beta two", "b two", "b1@x", "<cb@x> <b1@x>");

  it("keeps only the series linked to the cover letter, and reports the other", () => {
    const records = [coverA, a1, a2, coverB, b1, b2].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "a1@x");
    expect(series.patches.map((p) => p.message_id)).toEqual(["a1@x", "a2@x"]);
    expect(series.notes.join(" ")).toMatch(/2 posting\(s\) of v2 are not linked/);
  });

  it("a series sent without threading is not split up (no link to its cover at all)", () => {
    const x1 = msg("x1@x", "[PATCH v3 1/2] clk: x one", "x", null, null);
    const x2 = msg("x2@x", "[PATCH v3 2/2] clk: x two", "y", null, null);
    const cover = msg("xc@x", "[PATCH v3 0/2] clk: x", "cover", null, null);
    const records = [cover, x1, x2].map((m, i) => recordOf(i, m));
    expect(buildSeries(records, "x1@x").patches).toHaveLength(2);
  });
});

describe("superseded needs the same series size", () => {
  it("a v3 patch from a 3-patch series does not supersede v2 patch 1 of a 2-patch series", () => {
    const v2 = msg("v2@x", "[PATCH v2 1/2] clk: one", "one");
    const v2c = msg("v2c@x", "[PATCH v2 0/2] clk: cover", "c");
    const v3 = msg("v3@x", "[PATCH v3 1/3] clk: other", "other");
    const v3c = msg("v3c@x", "[PATCH v3 0/3] clk: other cover", "c");
    const records = [v2c, v2, v3c, v3].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "v2@x"), records[0]!).patches[0]!;
    expect(report.superseded_by).toBeNull();
  });
});

describe("the series of the target, not the first cover letter", () => {
  const coverA = msg("ca@x", "[PATCH v2 0/2] clk: alpha", "cover A");
  const a1 = msg("a1@x", "[PATCH v2 1/2] clk: alpha one", "a one", "ca@x", "<ca@x>");
  const a2 = msg("a2@x", "[PATCH v2 2/2] clk: alpha two", "a two", "a1@x", "<ca@x> <a1@x>");
  const coverB = msg("cb@x", "[PATCH v2 0/2] gpio: beta", "cover B");
  const b1 = msg("b1@x", "[PATCH v2 1/2] gpio: beta one", "b one", "cb@x", "<cb@x>");
  const b2 = msg("b2@x", "[PATCH v2 2/2] gpio: beta two", "b two", "b1@x", "<cb@x> <b1@x>");
  const records = [coverA, a1, a2, coverB, b1, b2].map((m, i) => recordOf(i, m));

  it("a target in series B gets series B, even though series A's cover comes first in the thread", () => {
    const series = buildSeries(records, "b1@x");
    expect(series.cover_letter?.message_id).toBe("cb@x");
    expect(series.patches.map((p) => p.message_id)).toEqual(["b1@x", "b2@x"]);
  });

  it("a target in series B's second patch is also series B", () => {
    expect(buildSeries(records, "b2@x").cover_letter?.message_id).toBe("cb@x");
  });

  it("with two covers and an unlinked target, no cover is adopted and the ambiguity is reported", () => {
    const loose = msg("loose@x", "[PATCH v2 1/2] misc: loose", "no links");
    const recs = [coverA, coverB, loose].map((m, i) => recordOf(i, m));
    const series = buildSeries(recs, "loose@x");
    expect(series.cover_letter).toBeNull();
    expect(series.notes.join(" ")).toMatch(/cover letters of v2 .* cannot be identified/);
  });
});

describe("superseded is tied to the series, not only to index and size", () => {
  const v2c = msg("v2c@x", "[PATCH v2 0/2] clk: alpha", "c");
  const v2p = msg("v2p@x", "[PATCH v2 1/2] clk: alpha one", "one", "v2c@x", "<v2c@x>");
  it("a v3 re-post of the same series (same cover title, same size) supersedes v2", () => {
    const v3c = msg("v3c@x", "[PATCH v3 0/2] clk: alpha", "c3");
    const v3p = msg("v3p@x", "[PATCH v3 1/2] clk: alpha one", "one again", "v3c@x", "<v3c@x>");
    const records = [v2c, v2p, v3c, v3p].map((m, i) => recordOf(i, m));
    expect(patchStatusesOf(records, buildSeries(records, "v2p@x"), records[0]!).patches[0]!.superseded_by).toBe("v3p@x");
  });
  it("an unrelated v3 1/2 from another series (different cover title, same size) does not supersede", () => {
    const v3c = msg("v3c@x", "[PATCH v3 0/2] gpio: beta", "other");
    const v3p = msg("v3p@x", "[PATCH v3 1/2] gpio: beta one", "other one", "v3c@x", "<v3c@x>");
    const records = [v2c, v2p, v3c, v3p].map((m, i) => recordOf(i, m));
    expect(patchStatusesOf(records, buildSeries(records, "v2p@x"), records[0]!).patches[0]!.superseded_by).toBeNull();
  });
});

describe("summary: first and last by Date, archive order reported separately", () => {
  it("first_post is the earliest Date even when archive order starts elsewhere", () => {
    const at = (id: string, date: string, subject: string) => ({ ...msg(id, subject, "x"), date });
    const records = [
      at("p4@x", "Tue, 10 Mar 2026 15:20:12 +0000", "[PATCH 4/5] d"),
      at("p1@x", "Tue, 10 Mar 2026 15:20:09 +0000", "[PATCH 1/5] a"),
      at("c@x", "Tue, 10 Mar 2026 15:20:08 +0000", "[PATCH 0/5] cover")
    ].map((m, i) => recordOf(i, m));
    const s = summarizeThread(records, buildSeries([], null), "p4@x");
    expect(s.first_post?.message_id).toBe("c@x");
    expect(s.last_message?.message_id).toBe("p4@x");
    expect(s.archive_first?.message_id).toBe("p4@x");
  });
});
