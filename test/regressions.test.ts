import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { recordOf } from "../src/lore/records";
import { buildSeries } from "../src/lore/series";
import { patchStatusesOf } from "../src/lore/status";
import { summarizeThread } from "../src/lore/summary";
import { MboxScanner, iterateMboxStream } from "../src/lore/mbox-stream";
import { threadFixture } from "./fixtures";
import type { ParsedLoreMessage } from "../src/lore/types";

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
    const report = patchStatusesOf(records, series, records.find((r) => r.subject_info.index === 0) ?? null);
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
    expect(r.verdicts[0]).toMatchObject({ verdict: "applied", commit: sha });
  });
});

describe("open questions", () => {
  const asker = recordOf(0, msg("q@x", ["Andreas", "a@x.org"], "Re: [PATCH] foo", "@Jens can you pick this up?"));
  const applied = (fromName: string, fromAddr: string, body: string) =>
    recordOf(1, msg("d@x", [fromName, fromAddr], "Re: [PATCH] foo", body, "p@x"));

  it("is possibly_answered when a later maintainer message records the decision", () => {
    const records = [asker, applied("Jens", "j@x.org", "Applied, thanks!")];
    const s = summarizeThread(records, buildSeries([], null), "q@x");
    expect(s.open_questions).toEqual([expect.objectContaining({ state: "possibly_answered", evidence_message_id: "d@x" })]);
  });

  it("is open when nothing later responds", () => {
    const s = summarizeThread([asker], buildSeries([], null), "q@x");
    expect(s.open_questions).toEqual([expect.objectContaining({ state: "open", evidence_message_id: null })]);
  });

  it("is closed by a direct reply from someone else", () => {
    const reply = recordOf(1, msg("r@x", ["Jens", "j@x.org"], "Re: [PATCH] foo", "Yes, I will look.", "q@x"));
    const s = summarizeThread([asker, reply], buildSeries([], null), "q@x");
    expect(s.open_questions).toEqual([]);
  });
});

describe("large mailbox", () => {
  it("streams a mailbox whose decompressed size is over 8 MiB without holding it all", async () => {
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
  }, 60_000);
});
