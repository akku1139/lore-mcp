import { describe, expect, it } from "./harness.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { summarizeThread } from "../src/lore/summary.ts";
import { threadFixture } from "./fixtures.ts";

async function recordsOf(name: string) {
  return (await threadFixture(name)).map((m, i) => recordOf(i, m));
}

describe("patch series on real threads", () => {
  it("CCF 35-patch: complete series in order, changelog from the cover letter", async () => {
    const records = await recordsOf("ccf-35-patch.mbox.gz");
    const series = buildSeries(records, "20261013151734.3177690-1-akkun11.open@gmail.com");
    expect(series).toMatchObject({ is_series: true, version: 2, total: 35, missing_patch_indices: [] });
    expect(series.patches).toHaveLength(35);
    expect(series.patches.map((p) => p.index)).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
    expect(series.cover_letter?.changelog).toMatch(/Changes in v2/);
    expect(series.other_versions).toEqual([]);
  });

  it("PowerVR RFC: base-commit is attributed to the cover letter", async () => {
    const records = await recordsOf("powervr-sgx-v1.mbox.gz");
    const series = buildSeries(records, "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev");
    expect(series.total).toBe(13);
    expect(series.patches).toHaveLength(13);
    expect(series.base_commit).toEqual({
      value: "c88084027d0e922dd925b96e5a0d184ba04a8f43",
      source_message_id: "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev"
    });
  });

  it("rtw88 v2: changelog section and base-commit are found", async () => {
    const records = await recordsOf("rtw88-smartchip.mbox.gz");
    const cover = records.find((r) => r.subject_info.index === 0 && r.subject_info.isPatch)!;
    const series = buildSeries(records, cover.message_id);
    expect(series.version).toBe(2);
    expect(series.cover_letter?.changelog).toMatch(/Changes since v1/);
    expect(series.base_commit?.value).toBe("d366bccd01cdf2c712a046a55a75b3227b3ec298");
  });

  it("a reply is not a patch: the tool reports the target is not part of a series", async () => {
    const records = await recordsOf("rtw88-smartchip.mbox.gz");
    const reply = records.find((r) => r.message_id === "8ce23a574df64dc7bdacb6f286d79184@realtek.com")!;
    expect(reply.subject_info.isPatch).toBe(false);
    expect(buildSeries(records, reply.message_id).is_series).toBe(false);
  });

  it("an unnumbered single patch is still a patch in its series", async () => {
    const records = await recordsOf("rnull-spdx.mbox.gz");
    const series = buildSeries(records, "20261209122150.62736-1-akkun11.open@gmail.com");
    expect(series.patches).toHaveLength(1);
    expect(series.patches[0]!.index).toBeNull();
  });
});

describe("patch status with evidence", () => {
  it("rnull: applied, attributed to a direct reply from the maintainer", async () => {
    const records = await recordsOf("rnull-spdx.mbox.gz");
    const mid = "20261209122150.62736-1-akkun11.open@gmail.com";
    const series = buildSeries(records, mid);
    const report = patchStatusesOf(records, series);
    const target = report.patches.find((p) => p.message_id === mid)!;
    expect(target.state).toBe("applied");
    expect(target.applied?.commit).toBe("4fdf834ac7d24d6f10d3622ab8fd4b1020fca2fa");
    expect(target.evidence.find((e) => e.state === "applied")).toMatchObject({
      attribution: "direct_reply",
      message_id: "179682529985.9295.18014185307804419852.b4-ty@b4"
    });
  });

  it("PowerVR: nothing is reported as applied or queued without a status line", async () => {
    const records = await recordsOf("powervr-sgx-v1.mbox.gz");
    const series = buildSeries(records, "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev");
    const report = patchStatusesOf(records, series);
    expect(report.patches.some((p) => p.state === "applied" || p.state === "queued")).toBe(false);
  });
});

describe("thread summary", () => {
  it("counts messages, lists decisions with Message-IDs and classifies the timeline", async () => {
    const records = await recordsOf("rnull-spdx.mbox.gz");
    const series = buildSeries(records, "20261209122150.62736-1-akkun11.open@gmail.com");
    const summary = summarizeThread(records, series, "20261209122150.62736-1-akkun11.open@gmail.com");
    expect(summary.message_count).toBe(3);
    expect(summary.decisions.some((d) => d.verdict === "applied" && d.message_id?.includes("b4-ty"))).toBe(true);
    expect(summary.timeline.map((t) => t.kind)).toContain("patch");
    expect(summary.participants.length).toBeGreaterThan(0);
  });
});
/** A message built in memory, for threads a fixture does not cover. */
function note(id: string, subject: string, body: string, inReplyTo: string | null = null) {
  return {
    message_id: `<${id}>`, subject, from: { name: "Dev", address: "dev@x" }, sender: null, to: [], cc: [],
    date: "2026-12-13T00:00:00Z", in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: null,
    mailing_list: null, headers: [], content_type: null, transfer_encoding: null, charset: null,
    body_decoding: "as-is" as const, body_undecodable: false, body_note: null, body, body_truncated: false, attachments: []
  };
}
const fromMessages = (...messages: ReturnType<typeof note>[]) => messages.map((m, i) => recordOf(i, m));

describe("a series is not invented out of unrelated postings", () => {
  it("does not adopt the size of another posting of the same version", () => {
    // "[PATCH] foo bar" says nothing about being 1/5; borrowing a stranger's total invented three
    // missing patches and set the total a withdrawal would have to match.
    const records = fromMessages(
      note("t@x", "[PATCH] foo bar", "body"),
      note("p1@x", "[PATCH 1/5] foo bar", "one"),
      note("p2@x", "[PATCH 2/5] foo bar", "two")
    );
    const series = buildSeries(records, "t@x");
    expect(series.total).toBeNull();
    expect(series.missing_patch_indices).toEqual([]);
  });

  it("lists only postings that can be a revision of this series", () => {
    const records = fromMessages(
      note("c@x", "[PATCH v2 0/2] leds: foo", "cover"),
      note("a1@x", "[PATCH v2 1/2] leds: foo", "one", "c@x"),
      note("a2@x", "[PATCH v2 2/2] leds: foo", "two", "c@x"),
      note("u@x", "[PATCH 1/3] some: unrelated driver", "unrelated")
    );
    expect(buildSeries(records, "a1@x").other_versions).toEqual([]);
  });

  it("flags an unnumbered patch superseded by a repost without a cover letter", () => {
    const records = fromMessages(
      note("v1@x", "[PATCH] leds: fix one", "body"),
      note("v2@x", "[PATCH v2] leds: fix one", "body")
    );
    const series = buildSeries(records, "v1@x");
    expect(patchStatusesOf(records, series).patches[0]).toMatchObject({ state: "superseded", superseded_by: "v2@x" });
  });

  it("names the newest revision when several are in the thread", () => {
    const records = fromMessages(
      note("c1@x", "[PATCH 0/1] leds: fix one", "c"),
      note("p1@x", "[PATCH 1/1] leds: fix one", "one", "c1@x"),
      note("c2@x", "[PATCH v2 0/1] leds: fix one", "c"),
      note("p2@x", "[PATCH v2 1/1] leds: fix one", "one", "c2@x"),
      note("c3@x", "[PATCH v3 0/1] leds: fix one", "c"),
      note("p3@x", "[PATCH v3 1/1] leds: fix one", "one", "c3@x")
    );
    expect(patchStatusesOf(records, buildSeries(records, "p1@x")).patches[0]!.superseded_by).toBe("p3@x");
  });
});

describe("a clipped body is not analysed as if it were whole", () => {
  it("says so in the series notes", () => {
    const clipped = { ...note("p@x", "[PATCH 1/1] foo", "body"), body_truncated: true };
    const records = [recordOf(0, clipped)];
    const series = buildSeries(records, "p@x");
    expect(series.notes.some((n) => /clipped at 100000 characters/.test(n))).toBe(true);
  });
});
