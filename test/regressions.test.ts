import { describe, expect, it } from "./harness.ts";
import { gzipSync } from "node:zlib";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { summarizeThread } from "../src/lore/summary.ts";
import { MboxScanner, iterateMboxStream } from "../src/lore/mbox-stream.ts";
import { threadFixture } from "./fixtures.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (id: string, from: [string, string], subject: string, body: string, inReplyTo: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: from[0], address: from[1] }, sender: null, to: [], cc: [],
  date: "2026-12-10T00:00:00Z", in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: null, mailing_list: null,
  headers: [], content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is",
  body_undecodable: false, body_note: null, body, body_truncated: false, attachments: []
});

describe("series-level evidence", () => {
  it("lists each series-wide reply once and reports it as series state, not per patch", async () => {
    const records = (await threadFixture("ccf-35-patch.mbox.gz")).map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "20261013151734.3177690-1-akkun11.open@gmail.com");
    const report = patchStatusesOf(records, series);
    const keys = report.series_evidence.map((e) => `${e.message_id}|${e.line}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const p of report.patches) expect(p.evidence.every((e) => e.attribution !== "series_reply")).toBe(true);
    if (report.series_evidence.some((e) => e.state === "possibly_applied")) {
      expect(report.series_states).toContain("possibly_applied");
    }
  });
});

describe("applied commit", () => {
  it("finds commit: on a line several lines below the verdict", () => {
    const sha = "4fdf834ac7d24d6f10d3622ab8fd4b1020fca2fa";
    const r = recordOf(0, msg("a@x", ["J", "j@x"], "Re: [PATCH] rnull: Add license header",
      `Applied, thanks!\n\n[1/1] rnull: Add license header to Makefile\ncommit: ${sha}\n`, "p@x"));
    // The commit belongs to the [1/1] line, so it is carried by the per-patch entry, not the message verdict.
    expect(r.applied_list[0]).toMatchObject({ index: 1, commit: sha });
    expect(r.verdicts[0]).toMatchObject({ verdict: "applied", commit: null });
  });

  it("carries the notice branch to each listed patch", async () => {
    const records = (await threadFixture("ccf-35-patch.mbox.gz")).map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "20261013151734.3177690-1-akkun11.open@gmail.com");
    const report = patchStatusesOf(records, series);
    const one = report.patches.find((p) => p.index === 1)!;
    expect(one.applied?.branch).toBe("v7.4-next/clk");
    expect(one.applied?.commit).toBe("3c764a2e704fad616a96bcba09290fcd4344caeb");
    // series-level evidence must not borrow the first patch's commit
    expect(report.series_evidence.every((e) => e.commit === null)).toBe(true);
  });
});

describe("open questions are judged by the patch they concern", () => {
  const patch = msg("p@x", ["Dev", "dev@x.org"], "[PATCH 1/1] foo: fix bar", "Fix bar.\n\nSigned-off-by: Dev <dev@x.org>");
  const question = (inReplyTo: string | null, subject = "Re: [PATCH 1/1] foo: fix bar") =>
    msg("q@x", ["Andreas", "a@x.org"], subject, "@Jens can you pick this up?", inReplyTo);
  const notice = (body: string) => msg("n@x", ["Jens", "j@x.org"], "Re: [PATCH 1/1] foo: fix bar", body, "p@x");

  function summaryOf(messages: ParsedLoreMessage[], questionRecordIndex = 1) {
    const records = messages.map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@x");
    const statuses = patchStatusesOf(records, series).patches;
    return summarizeThread(records, series, "p@x", statuses).open_questions.filter((q) => q.message_id === "q@x" || questionRecordIndex >= 0);
  }

  it("is possibly_answered when the patch it concerns is applied", () => {
    const q = summaryOf([patch, question("p@x"), notice("Applied, thanks!\n\n[1/1] foo: fix bar\ncommit: " + "a".repeat(40))]);
    expect(q[0]).toMatchObject({ state: "possibly_answered", evidence_message_id: "n@x" });
  });

  it("is open when the patch it concerns is not applied", () => {
    const q = summaryOf([patch, question("p@x")]);
    expect(q[0]).toMatchObject({ state: "open", evidence_message_id: null });
  });

  it("is unknown when no patch can be matched, rather than guessed", () => {
    const q = summaryOf([question(null, "Re: something else entirely")]);
    expect(q[0]).toMatchObject({ state: "unknown", evidence_message_id: null });
  });

  it("is closed by a direct reply from someone else, and reports who closed it", () => {
    const reply = msg("r@x", ["Jens", "j@x.org"], "Re: [PATCH 1/1] foo: fix bar", "Yes, I will look.", "q@x");
    const records = [patch, question("p@x"), reply].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@x");
    const summary = summarizeThread(records, series, "p@x", patchStatusesOf(records, series).patches);
    expect(summary.open_questions).toEqual([]);
    expect(summary.answered_questions).toHaveLength(1);
    expect(summary.answered_questions[0]).toMatchObject({
      message_id: "q@x",
      from: "a@x.org",
      question: "@Jens can you pick this up?",
      answered_by_message_id: "r@x",
      answered_by: "j@x.org"
    });
    expect(summary.answered_questions_truncated).toBe(false);
  });

  it("is not closed by the asker's own follow-up", () => {
    const selfReply = msg("q2@x", ["Andreas", "a@x.org"], "Re: [PATCH 1/1] foo: fix bar", "Ping?", "q@x");
    const records = [patch, question("p@x"), selfReply].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@x");
    const summary = summarizeThread(records, series, "p@x", patchStatusesOf(records, series).patches);
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions.map((q) => q.message_id)).toContain("q@x");
  });
});

describe("applied notice lists", () => {
  it("applies a patch from a [NN/TT] line only when number and subject match", () => {
    const sha = "c".repeat(40);
    const patchA = msg("a@x", ["Dev", "d@x"], "[PATCH 1/2] clk: fix one", "one");
    const patchB = msg("b@x", ["Dev", "d@x"], "[PATCH 2/2] clk: fix two", "two");
    const cover = msg("c@x", ["Dev", "d@x"], "[PATCH 0/2] clk: fixes", "cover");
    const notice = msg("n@x", ["Jens", "j@x"], "Re: [PATCH 0/2] clk: fixes",
      `Applied to clk-next, thanks!\n\n[1/2] clk: fix one\n        commit: ${sha}\n[2/2] clk: a different title\n        commit: ${"d".repeat(40)}`,
      "c@x");
    const records = [cover, patchA, patchB, notice].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "a@x");
    const report = patchStatusesOf(records, series).patches;
    const one = report.find((p) => p.index === 1)!;
    const two = report.find((p) => p.index === 2)!;
    expect(one.state).toBe("applied");
    expect(one.applied?.commit).toBe(sha);
    expect(one.listed_in_applied_notice).toBe(true);
    expect(two.state).toBe("possibly_applied");
  });
});

describe("large mailbox", () => {
  it("streams a mailbox whose decompressed size is over 8 MiB without holding it all", { timeout: 60_000 }, async () => {
    // ~9 MiB of mbox: 90 messages of ~100 KiB of pseudo-random text, so the gzip stays large too.
    const parts: string[] = [];
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 \n";
    for (let m = 0; m < 90; m += 1) {
      parts.push(`From mboxrd@z Thu Jan  1 00:00:00 1970\nMessage-ID: <m${m}@x>\nSubject: [PATCH ${m + 1}/90] t\n\n`);
      let body = "";
      for (let i = 0; i < 100_000; i += 1) body += alphabet[rnd() % alphabet.length];
      parts.push(body + "\n");
    }
    const raw = new TextEncoder().encode(parts.join(""));
    expect(raw.byteLength).toBeGreaterThan(8 * 1024 * 1024);
    const gz = gzipSync(raw);
    const { DecompressionStream, ReadableStream } = globalThis as unknown as {
      DecompressionStream: new (f: string) => TransformStream<Uint8Array, Uint8Array>;
      ReadableStream: typeof globalThis.ReadableStream;
    };
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < gz.byteLength; i += 65_536) c.enqueue(gz.subarray(i, i + 65_536));
        c.close();
      }
    }).pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);

    let count = 0;
    let kept = 0;
    for await (const message of iterateMboxStream(source, 64 * 1024 * 1024)) {
      count += 1;
      if (message.index >= 40 && message.index < 50) kept += message.bytes.byteLength;
    }
    expect(count).toBe(90);
    expect(kept).toBeGreaterThan(0);
    void MboxScanner;
  });
});

describe("CCF partial application on real data", () => {
  it("applies the 30 listed patches and leaves 15, 30, 32, 33, 34 unapplied", async () => {
    const records = (await threadFixture("ccf-35-patch.mbox.gz")).map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "20261013151734.3177690-1-akkun11.open@gmail.com");
    const report = patchStatusesOf(records, series);
    const applied = report.patches.filter((p) => p.state === "applied").map((p) => p.index);
    const notApplied = report.patches.filter((p) => p.state !== "applied").map((p) => p.index);
    expect(applied).toEqual([1,2,3,4,5,6,7,8,9,10,11,12,13,14,16,17,18,19,20,21,22,23,24,25,26,27,28,29,31,35]);
    expect(notApplied).toEqual([15,30,32,33,34]);
    expect(report.patches.find((p) => p.index === 1)!.applied?.commit).toBe("3c764a2e704fad616a96bcba09290fcd4344caeb");
    expect(report.patches.find((p) => p.index === 15)!.listed_in_applied_notice).toBe(false);
  });
});

describe("version and series-wide rules", () => {
  const p = (n: number, v: number, id: string) => msg(id, ["Dev", "dev@x"], `[PATCH v${v} ${n}/2] clk: fix ${n}`, `body ${n}`);
  const cover = (v: number) => msg(`c${v}@x`, ["Dev", "dev@x"], `[PATCH v${v} 0/2] clk: fixes`, "cover");

  it("does not count a reviewer's Reviewed-by on v1 for v2 of the same patch", () => {
    const old = msg("r1@x", ["Rev", "rev@x"], "Re: [PATCH v1 1/2] clk: fix 1", "Reviewed-by: Rev <rev@x>", "p1v1@x");
    const records = [cover(2), p(1, 2, "p1v2@x"), p(2, 2, "p2v2@x"), old].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1v2@x")).patches;
    expect(report.find((x) => x.index === 1)!.reviews).toEqual([]);
  });

  it("keeps an untagged reply's Reviewed-by for the patch it answers", () => {
    const reply = msg("r2@x", ["Rev", "rev@x"], "Re: [PATCH v2 1/2] clk: fix 1", "Reviewed-by: Rev <rev@x>", "p1v2@x");
    const records = [cover(2), p(1, 2, "p1v2@x"), p(2, 2, "p2v2@x"), reply].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1v2@x")).patches;
    expect(report.find((x) => x.index === 1)!.reviews).toEqual([expect.objectContaining({ name: "Reviewed-by" })]);
  });

  it("a Nacked-by to the cover letter rejects every patch, even when it names several", () => {
    const nak = msg("nak@x", ["Maint", "m@x"], "Re: [PATCH v2 0/2] clk: fixes",
      "Nacked-by: Maint <m@x>\n\nNot for this cycle, see 1/2 and 2/2.", "c2@x");
    const records = [cover(2), p(1, 2, "p1v2@x"), p(2, 2, "p2v2@x"), nak].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1v2@x")).patches;
    expect(report.map((x) => x.state)).toEqual(["rejected", "rejected"]);
  });
});

describe("series rejection through a reply chain", () => {
  const cover = msg("c@x", ["Dev", "dev@x"], "[RFC PATCH v2 0/2] RDMA: prepare", "cover");
  const p1 = msg("p1@x", ["Dev", "dev@x"], "[RFC PATCH v2 1/2] RDMA: one", "one", "c@x");
  const p2 = msg("p2@x", ["Dev", "dev@x"], "[RFC PATCH v2 2/2] RDMA: two", "two", "c@x");

  it("a Nacked-by in a chain under the cover letter rejects every patch, though In-Reply-To is an intermediate reply", () => {
    const mid = msg("mid@x", ["Bot", "bot@x"], "Re: [RFC PATCH v2 1/2] RDMA: one", "Some review text.", "p1@x");
    const nak = {
      ...msg("nak@x", ["Lorenzo", "ljs@x"], "Re: [RFC PATCH v2 0/2] RDMA: prepare", "Nacked-by: Lorenzo <ljs@x>", "mid@x"),
      references: "<c@x> <p1@x> <mid@x>"
    };
    const records = [cover, p1, p2, mid, nak].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1@x")).patches;
    expect(report.map((p) => p.state)).toEqual(["rejected", "rejected"]);
  });

  it("a Nacked-by in a reply to one patch does not reject the others", () => {
    const nak = {
      ...msg("nak2@x", ["Lorenzo", "ljs@x"], "Re: [RFC PATCH v2 1/2] RDMA: one", "Nacked-by: Lorenzo <ljs@x>", "p1@x"),
      references: "<c@x> <p1@x>"
    };
    const records = [cover, p1, p2, nak].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1@x")).patches;
    expect(report.find((p) => p.index === 1)!.state).toBe("rejected");
    expect(report.find((p) => p.index === 2)!.state).toBe("posted");
  });
});

describe("duplicate archive copies and placeholder references", () => {
  it("one NAK archived twice (two lists, same Message-ID) is one piece of evidence per patch", () => {
    const cover = msg("c@x", ["Dev", "dev@x"], "[RFC PATCH v2 0/2] RDMA: prepare", "cover");
    const p1 = msg("p1@x", ["Dev", "dev@x"], "[RFC PATCH v2 1/2] RDMA: one", "one", "c@x");
    const p2 = msg("p2@x", ["Dev", "dev@x"], "[RFC PATCH v2 2/2] RDMA: two", "two", "c@x");
    const nak = { ...msg("nak@x", ["Lorenzo", "ljs@x"], "Re: [RFC PATCH v2 0/2] RDMA: prepare", "Nacked-by: Lorenzo <ljs@x>", "c@x") };
    const records = [cover, p1, p2, nak, { ...nak }].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1@x")).patches;
    for (const p of report) {
      expect(p.evidence.filter((e) => e.message_id === "nak@x")).toHaveLength(1);
    }
  });

  it("a placeholder protonmail.internalid in References does not change the verdict (real rnull thread)", async () => {
    const records = (await threadFixture("rnull-spdx.mbox.gz")).map((m, i) => recordOf(i, m));
    const ghost = records.find((r) => r.references.some((id) => id.endsWith("@protonmail.internalid")));
    expect(ghost).toBeDefined();
    const series = buildSeries(records, "20261209122150.62736-1-akkun11.open@gmail.com");
    const target = patchStatusesOf(records, series).patches[0]!;
    expect(target.state).toBe("applied");
    expect(target.applied?.commit).toBe("4fdf834ac7d24d6f10d3622ab8fd4b1020fca2fa");
  });
});

describe("placeholder References and the series-wide path (cover passed)", () => {
  const cover = msg("c@x", ["Dev", "dev@x"], "[RFC PATCH v2 0/2] RDMA: prepare", "cover");
  const p1 = msg("p1@x", ["Dev", "dev@x"], "[RFC PATCH v2 1/2] RDMA: one", "one", "c@x");
  const p2 = msg("p2@x", ["Dev", "dev@x"], "[RFC PATCH v2 2/2] RDMA: two", "two", "c@x");
  const withRefs = (m: ParsedLoreMessage, refs: string) => ({ ...m, references: refs });

  it("ghost ID plus the real cover in References: a NAK is series-wide and rejects every patch", () => {
    const nak = withRefs(
      msg("nak@x", ["Lorenzo", "ljs@x"], "Re: [RFC PATCH v2 0/2] RDMA: prepare", "Nacked-by: Lorenzo <ljs@x>", "ghost@protonmail.internalid"),
      "<ghost@protonmail.internalid> <c@x>"
    );
    const records = [cover, p1, p2, nak].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1@x")).patches;
    expect(report.map((p) => p.state)).toEqual(["rejected", "rejected"]);
  });

  it("ghost ID only in References: the NAK is not treated as series-wide", () => {
    const nak = withRefs(
      msg("nak2@x", ["Lorenzo", "ljs@x"], "Re: [RFC PATCH v2 0/2] RDMA: prepare", "Nacked-by: Lorenzo <ljs@x>", null),
      "<ghost@protonmail.internalid>"
    );
    const records = [cover, p1, p2, nak].map((m, i) => recordOf(i, m));
    const report = patchStatusesOf(records, buildSeries(records, "p1@x")).patches;
    expect(report.map((p) => p.state)).toEqual(["posted", "posted"]);
  });
});
