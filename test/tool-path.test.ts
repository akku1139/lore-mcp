import { describe, expect, it } from "./harness.ts";
import { recordOf, type ThreadRecord } from "../src/lore/records.ts";
import { patchStatusResult, summaryResult } from "../src/lore/analysis.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: "Dev", address: "dev@x" }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const toRecords = (ms: ParsedLoreMessage[]): ThreadRecord[] => ms.map((m, i) => recordOf(i, m));

// Two series of the same version in one thread: alpha (clk) and beta (gpio).
const alpha = [
  msg("ca@x", "[PATCH v2 0/2] clk: alpha", "cover A"),
  msg("a1@x", "[PATCH v2 1/2] clk: alpha one", "a one", "ca@x", "<ca@x>"),
  msg("a2@x", "[PATCH v2 2/2] clk: alpha two", "a two", "a1@x", "<ca@x> <a1@x>")
];
const beta = [
  msg("cb@x", "[PATCH v2 0/2] gpio: beta", "cover B"),
  msg("b1@x", "[PATCH v2 1/2] gpio: beta one", "b one", "cb@x", "<cb@x>"),
  msg("b2@x", "[PATCH v2 2/2] gpio: beta two", "b two", "b1@x", "<cb@x> <b1@x>")
];

describe("tool path: status uses the target's own series", () => {
  it("a NAK under beta's cover rejects beta's patches and leaves alpha's untouched", () => {
    const nak = msg("nakb@x", "Re: [PATCH v2 0/2] gpio: beta", "Nacked-by: Maint <m@x>", "cb@x", "<cb@x>");
    const records = toRecords([...alpha, ...beta, nak]);
    expect(patchStatusResult(records, "b1@x").patches.map((p) => p.state)).toEqual(["rejected", "rejected"]);
    expect(patchStatusResult(records, "a1@x").patches.map((p) => p.state)).toEqual(["posted", "posted"]);
    expect(patchStatusResult(records, "b1@x").series.cover_message_id).toBe("cb@x");
  });

  it("a v3 re-post of beta does not supersede alpha", () => {
    const v3b = [
      msg("cb3@x", "[PATCH v3 0/2] gpio: beta", "cover B v3"),
      msg("b1v3@x", "[PATCH v3 1/2] gpio: beta one", "b one again", "cb3@x", "<cb3@x>")
    ];
    const records = toRecords([...alpha, ...beta, ...v3b]);
    expect(patchStatusResult(records, "a1@x").patches[0]!.superseded_by).toBeNull();
    expect(patchStatusResult(records, "b1@x").patches[0]!.superseded_by).toBe("b1v3@x");
  });

  it("a target linked to two covers gets no cover letter and says why", () => {
    const shared = msg("shared@x", "[PATCH v2 1/2] misc: shared", "x", "cb@x", "<ca@x> <cb@x>");
    const records = toRecords([...alpha, ...beta, shared]);
    const result = patchStatusResult(records, "shared@x");
    expect(result.series.cover_message_id).toBeNull();
    expect(result.series.notes.join(" ")).toMatch(/linked to 2 cover letters/);
  });
});

describe("tool path: summary of a reply picks the series of the patches it links to", () => {
  it("a reply to beta's patch is summarised with beta's series", () => {
    const reply = msg("rb@x", "Re: [PATCH v2 1/2] gpio: beta one", "Looks fine.", "b1@x", "<cb@x> <b1@x>");
    const records = toRecords([...alpha, ...beta, reply]);
    expect(summaryResult(records, "rb@x").series?.cover_message_id).toBe("cb@x");
  });

  it("a reply linking to patches of both series claims no series", () => {
    const reply = msg("rx@x", "Re: something", "Looks fine.", "b1@x", "<ca@x> <a1@x> <cb@x> <b1@x>");
    const records = toRecords([...alpha, ...beta, reply]);
    expect(summaryResult(records, "rx@x").series).toBeNull();
  });
});
