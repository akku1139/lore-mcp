import { describe, expect, it } from "./harness.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { patchStatusResult } from "../src/lore/analysis.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (
  id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null,
  from: [string, string] = ["Dev", "dev@x"]
): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: from[0], address: from[1] }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});

const COVER = "[PATCH 0/5] pmdomain: alpha power";
const patchSubject = (i: number): string => `[PATCH ${i}/5] pmdomain: alpha power (${i})`;

function series5(): { cover: ParsedLoreMessage; patches: ParsedLoreMessage[] } {
  const cover = msg("c@x", COVER, "cover body");
  const patches = [1, 2, 3, 4, 5].map((i) => msg(`p${i}@x`, patchSubject(i), `body ${i}`, "c@x", "<c@x>"));
  return { cover, patches };
}

// A Sashiko-style cover summary: severity bullets for some patches and an explicit "1/5 and 3/5 OK".
const seriesSummaryBody = [
  "Here is the automated series review.",
  "- [Medium] patch 2/5: register offset handling wants a shared helper",
  "- [Low] patch 4/5: consider reusing the mfd clock name",
  "- [Low] patch 5/5: trailing newline",
  "Patches 1/5 and 3/5 look good, no findings."
].join("\n");

describe("series-wide AI reviews", () => {
  it("collects a cover-level review once, separate from per-patch reviews, without changing states", () => {
    const { cover, patches } = series5();
    const summary = msg("sashiko@x", `Re: ${COVER}`, seriesSummaryBody, "c@x", "<c@x>");
    const records = [cover, ...patches, summary].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");

    expect(result.series_reviews).toHaveLength(1);
    const review = result.series_reviews[0]!;
    expect(review).toMatchObject({
      kind: "ai_review",
      message_id: "sashiko@x",
      from: "dev@x",
      name: "Dev",
      patch_total: 5
    });
    expect(review.value).toContain("3 findings");
    expect(review.severities).toEqual({ critical: 0, high: 0, medium: 1, low: 2 });
    // The numbers the report names are kept as references, in archive order-independent form.
    expect(review.mentioned_patches).toEqual([1, 2, 3, 4, 5]);

    // The summary is series-level: it is never copied into any patch's own reviews.
    for (const p of result.patches) expect(p.reviews).toEqual([]);
    // Review findings are not verdict evidence and do not move patch or series states.
    expect(result.series_evidence).toEqual([]);
    expect(result.series_states).toEqual([]);
    expect(result.patches.map((p) => p.state)).toEqual(["posted", "posted", "posted", "posted", "posted"]);
  });

  it("marks a whole-series zero-finding completion as a clean series review", () => {
    const { cover, patches } = series5();
    const bot: [string, string] = ["Sashiko", "sashiko-bot@kernel.org"];
    const done = msg("done@x", `Re: ${COVER}`,
      "Sashiko has reviewed this 5-patch series and found no issues.", "c@x", "<c@x>", bot);
    const records = [cover, ...patches, done].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");

    expect(result.series_reviews).toHaveLength(1);
    const review = result.series_reviews[0]!;
    expect(review).toMatchObject({
      kind: "ai_review",
      message_id: "done@x",
      from: "sashiko-bot@kernel.org",
      name: "Sashiko",
      clean: true,
      value: "no issues found",
      severities: { critical: 0, high: 0, medium: 0, low: 0 }
    });
    // A clean series summary is not a per-patch review, verdict evidence, or an open state.
    for (const p of result.patches) expect(p.reviews).toEqual([]);
    expect(result.series_evidence).toEqual([]);
    expect(result.series_states).toEqual([]);
  });

  it("dedupes the same report seen for every patch (and a repeated copy) to one entry", () => {
    const { cover, patches } = series5();
    const summary = msg("sashiko@x", `Re: ${COVER}`, seriesSummaryBody, "c@x", "<c@x>");
    // The per-patch loop visits a cover reply once per patch, and a relay copy can repeat the id.
    const records = [cover, ...patches, summary, summary].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p1@x");
    const report = patchStatusesOf(records, series);
    expect(report.series_reviews).toHaveLength(1);
    expect(report.series_reviews[0]!.message_id).toBe("sashiko@x");
  });

  it("keeps a direct patch review in patches[].reviews and out of series_reviews", () => {
    const { cover, patches } = series5();
    const directBody = "- [High] patch 2/5: missing clock gating in the enable path\n";
    const reply = msg("sashiko@x", "Re: [PATCH 2/5] pmdomain: alpha power (2)", directBody, "p2@x", "<p2@x>");
    const records = [cover, ...patches, reply].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");

    expect(result.series_reviews).toEqual([]);
    const p2 = result.patches.find((p) => p.index === 2)!;
    expect(p2.reviews).toHaveLength(1);
    expect(p2.reviews[0]!.kind).toBe("ai_review");
    expect(p2.state).toBe("under_review");
    // A reply addressed to patch 2 is not a review of the other patches.
    for (const p of result.patches.filter((x) => x.index !== 2)) expect(p.reviews).toEqual([]);
  });

  it("always returns an empty series_reviews array (never undefined) when there is no review", () => {
    const { cover, patches } = series5();
    const records = [cover, ...patches].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");
    expect(result.series_reviews).toEqual([]);
    expect(result.series_evidence).toEqual([]);
    expect(result.patches.map((p) => p.state)).toEqual(["posted", "posted", "posted", "posted", "posted"]);
  });

  it("does not leak another series' cover review into this series", () => {
    const coverA = msg("ca@x", "[PATCH v2 0/2] clk: alpha", "cover A");
    const a1 = msg("a1@x", "[PATCH v2 1/2] clk: alpha one", "a1", "ca@x", "<ca@x>");
    const a2 = msg("a2@x", "[PATCH v2 2/2] clk: alpha two", "a2", "a1@x", "<ca@x> <a1@x>");
    const coverB = msg("cb@x", "[PATCH v2 0/2] gpio: beta", "cover B");
    const b1 = msg("b1@x", "[PATCH v2 1/2] gpio: beta one", "b1", "cb@x", "<cb@x>");
    const b2 = msg("b2@x", "[PATCH v2 2/2] gpio: beta two", "b2", "b1@x", "<cb@x> <b1@x>");
    const summaryA = msg(
      "sa@x", "Re: [PATCH v2 0/2] clk: alpha",
      "- [Medium] patch 1/2: one issue\n- [Low] patch 2/2: another\n", "ca@x", "<ca@x>"
    );
    const records = [coverA, a1, a2, coverB, b1, b2, summaryA].map((m, i) => recordOf(i, m));

    const aResult = patchStatusResult(records, "a1@x");
    expect(aResult.series_reviews).toHaveLength(1);
    expect(aResult.series_reviews[0]!.message_id).toBe("sa@x");

    const bResult = patchStatusResult(records, "b1@x");
    expect(bResult.series_reviews).toEqual([]);
    for (const p of bResult.patches) expect(p.reviews).toEqual([]);
  });

  it("captures a report-less cover summary when the same reviewer has structured patch reviews", () => {
    const { cover, patches } = series5();
    const bot: [string, string] = ["Sashiko", "sashiko-bot@kernel.org"];
    const d2 = msg("d2@x", "Re: [PATCH 2/5] pmdomain: alpha power (2)",
      "- [Medium] dt-bindings: issue A\n- [Low] dt-bindings: issue B\n", "p2@x", "<p2@x>", bot);
    const d4 = msg("d4@x", "Re: [PATCH 4/5] pmdomain: alpha power (4)",
      "- [Medium] pmdomain: issue C\n- [Medium] pmdomain: issue D\n", "p4@x", "<p4@x>", bot);
    const d5 = msg("d5@x", "Re: [PATCH 5/5] pmdomain: alpha power (5)",
      "- [Low] dts: issue E\n", "p5@x", "<p5@x>", bot);
    // Aggregate cover summary: prose only, no [Severity] bullets, "Patch N" wording (no N/M slash).
    const summaryBody = [
      "Sashiko has finished reviewing this 5-patch series:",
      "",
      "- Patches 1 and 3: no issues found.",
      "- Patch 2 (\"dt-bindings\"): 2 potential issues (1 Medium, 1 Low)",
      "- Patch 4 (\"pmdomain\"): 2 potential issues (2 Medium)",
      "- Patch 5 (\"arm64\"): 1 potential issue (1 Low)",
      "",
      "Detailed reviews have been sent as separate replies to patches 2, 4, and 5."
    ].join("\n");
    const agg = msg("sashiko-sum@x", `Re: ${COVER}`, summaryBody, "c@x", "<c@x>", bot);
    const records = [cover, ...patches, d2, d4, d5, agg].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");

    // Only the cover summary is a series review; the three direct replies stay per-patch.
    expect(result.series_reviews).toHaveLength(1);
    const s = result.series_reviews[0]!;
    expect(s).toMatchObject({
      kind: "ai_review",
      message_id: "sashiko-sum@x",
      from: "sashiko-bot@kernel.org",
      name: "Sashiko"
    });
    expect(s.value).toContain("finished reviewing");
    expect(s.severities).toBeUndefined();   // aggregate carries no severity report
    expect(s.patch_total).toBeUndefined();  // no explicit N/M denominator in the prose
    expect(s.mentioned_patches).toEqual([1, 2, 3, 4, 5]);

    // Direct findings remain on patches 2/4/5; the summary does not review 1/3 or move series states.
    expect(result.patches.find((p) => p.index === 2)!.reviews).toHaveLength(1);
    expect(result.patches.find((p) => p.index === 4)!.reviews).toHaveLength(1);
    expect(result.patches.find((p) => p.index === 5)!.reviews).toHaveLength(1);
    expect(result.patches.find((p) => p.index === 1)!.reviews).toEqual([]);
    expect(result.patches.find((p) => p.index === 3)!.reviews).toEqual([]);
    expect(result.patches.find((p) => p.index === 1)!.state).toBe("posted");
    expect(result.patches.find((p) => p.index === 3)!.state).toBe("posted");
    expect(result.series_evidence).toEqual([]);
    expect(result.series_states).toEqual([]);
  });

  it("does not promote an uncorroborated cover reply to an AI review, even from a *-bot sender", () => {
    const cover = msg("c@x", "[PATCH 0/2] x: alpha", "cover");
    const p1 = msg("p1@x", "[PATCH 1/2] x: alpha one", "one", "c@x", "<c@x>");
    const p2 = msg("p2@x", "[PATCH 2/2] x: alpha two", "two", "c@x", "<c@x>");
    // No review_report, and no structured review from this sender anywhere in the series.
    const botReply = msg("ci@x", "Re: [PATCH 0/2] x: alpha", "CI looks at this series.\n", "c@x", "<c@x>", ["CI", "ci-bot@x"]);
    const records = [cover, p1, p2, botReply].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");
    expect(result.series_reviews).toEqual([]);
    for (const p of result.patches) expect(p.reviews).toEqual([]);
  });

  it("does not promote a corroborated reviewer's ordinary cover question to a series review", () => {
    const cover = msg("c@x", "[PATCH 0/2] clk: alpha", "cover");
    const p1 = msg("p1@x", "[PATCH 1/2] clk: alpha one", "one", "c@x", "<c@x>");
    const p2 = msg("p2@x", "[PATCH 2/2] clk: alpha two", "two", "c@x", "<c@x>");
    const bot: [string, string] = ["Sashiko", "sashiko-bot@kernel.org"];
    // A structured per-patch review establishes the reviewer identity for this series.
    const review = msg("rv@x", "Re: [PATCH 2/2] clk: alpha two",
      "- [Medium] clk: parent clock ungated before enable\n", "p2@x", "<p2@x>", bot);
    // Same sender, later, ordinary discussion on the cover: no findings report, just a question.
    const question = msg("q@x", "Re: [PATCH 0/2] clk: alpha",
      "Why does this series need the parent clock ungated in probe?\n", "c@x", "<c@x>", bot);
    const records = [cover, p1, p2, review, question].map((m, i) => recordOf(i, m));
    const result = patchStatusResult(records, "p1@x");

    // The direct review stays on patch 2 ...
    expect(result.patches.find((p) => p.index === 2)!.reviews).toHaveLength(1);
    // ... but the ordinary cover question is not turned into an AI series review.
    expect(result.series_reviews).toEqual([]);
    for (const p of result.patches) {
      if (p.index === 2) continue;
      expect(p.reviews).toEqual([]);
    }
  });
});
