import { describe, expect, it } from "./harness.ts";
import { recordOf, type ThreadRecord } from "../src/lore/records.ts";
import { patchStatusResult, summaryResult } from "../src/lore/analysis.ts";
import { decodeCursor, encodeCursor } from "../src/lore/thread.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null, date: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: "Rev", address: "rev@x" }, sender: null, to: [], cc: [],
  date, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const toRecords = (ms: ParsedLoreMessage[]): ThreadRecord[] => ms.map((m, i) => recordOf(i, m));
const patch = msg("p1@x", "[PATCH net 1/2] usb: gadget: fix the thing", "Fix the thing.");
const patch2 = msg("p2@x", "[PATCH net 2/2] usb: gadget: other", "Other.");
const state = (records: ThreadRecord[], mid: string) => patchStatusResult(records, mid).target?.state;

describe("Fwd with In-Reply-To is a forward", () => {
  it("is classified as a forward (announcement here), not a reply", () => {
    const f = msg("f@x", "Fwd: [ANNOUNCE] 1st isar meetup", "Save the date.", "parent@x");
    const records = toRecords([msg("parent@x", "[ANNOUNCE] x", "a"), f]);
    const kinds = summaryResult(records, "parent@x").timeline.map((t) => [t.message_id, t.kind]);
    expect(kinds).toContainEqual(["f@x", "announcement"]);
  });
});

describe("change requests from prose and one-line remarks", () => {
  it("a bulleted change request in prose counts", () => {
    const reply = msg("r1@x", "Re: [PATCH net 1/2] usb: gadget: fix the thing", "Review:\n- Please fix the locking in v2.", "p1@x");
    expect(state(toRecords([patch, reply]), "p1@x")).toBe("changes_requested");
  });
  it("a mail-client remark that also says 'check' is not a change request", () => {
    const reply = msg("r2@x", "Re: [PATCH net 1/2] usb: gadget: fix the thing",
      "Please fix your email client and check your line wrapping.", "p1@x");
    expect(state(toRecords([patch, reply]), "p1@x")).toBe("posted");
  });
});

describe("forwarded applied notices are not evidence", () => {
  it("a forward carrying a [1/2] notice with a commit does not mark the patch applied", () => {
    const fwd = msg("fw@x", "Fwd: Applied to clk-next",
      "Applied to clk-next, thanks!\n\n[1/2] usb: gadget: fix the thing\ncommit: " + "a".repeat(40));
    const records = toRecords([patch, patch2, fwd]);
    expect(state(records, "p1@x")).toBe("posted");
  });
});

describe("duplicate archive copies", () => {
  it("message_count counts one mail archived twice once", () => {
    const dup = msg("p1@x", "[PATCH net 1/2] usb: gadget: fix the thing", "Fix the thing.");
    const records = toRecords([patch, dup, patch2]);
    expect(summaryResult(records, "p1@x").message_count).toBe(2);
  });
});

describe("a requested resend", () => {
  it("reports the series posting for that number instead of target null", () => {
    // The same version posted again (a resend of patch 1/2 with the same tag).
    const resend = msg("p1b@x", "[PATCH net 1/2] usb: gadget: fix the thing", "Fix the thing, again.");
    const records = toRecords([patch, patch2, resend]);
    const result = patchStatusResult(records, "p1b@x");
    expect(result.target).not.toBeNull();
    expect(result.requested_is_later_posting).toBe(true);
    expect(result.status_message_id).toBe("p1@x");
    expect(result.target?.message_id).toBe("p1@x");
  });
});

describe("listed_in_applied_notice needs the full title", () => {
  it("a notice that matches only the number leaves the patch listed=false, possibly_applied", () => {
    // Linked to the series through References (not a direct reply), so it is a notice for this series.
    const notice = msg("n@x", "Applied to clk-next", "Applied, thanks!\n\n[1/2] usb: gadget: a different title\ncommit: " + "b".repeat(40), null, "<p1@x>");
    const records = toRecords([patch, patch2, notice]);
    const target = patchStatusResult(records, "p1@x").target!;
    expect(target.listed_in_applied_notice).toBe(false);
    expect(target.state).toBe("possibly_applied");
  });
});

describe("cursor integers", () => {
  it("rejects a fractional offset", () => {
    const bad = Buffer.from(JSON.stringify({ v: 1, o: 1.5, m: "x@y", t: 3 })).toString("base64url");
    expect(() => decodeCursor(bad)).toThrow(/not valid/);
  });
  it("accepts a valid cursor", () => {
    expect(decodeCursor(encodeCursor({ o: 10, m: "x@y", t: 3 }))).toMatchObject({ o: 10, t: 3 });
  });
});
describe("a retitled resend", () => {
  it("says the reported patch is a different posting, instead of presenting it as this one", () => {
    // The series keeps the first posting of number 2; asking about the retitled resend returned that
    // other posting's status as if it were the requested message's.
    const recs = [
      msg("c@x", "[PATCH 0/3] leds: fix", "cover"),
      msg("p1@x", "[PATCH 1/3] leds: one", "one", "c@x"),
      msg("p2@x", "[PATCH 2/3] leds: old title", "two", "c@x"),
      msg("p2b@x", "[PATCH 2/3] leds: new title", "two again", "c@x"),
      msg("p3@x", "[PATCH 3/3] leds: three", "three", "c@x")
    ];
    const result = patchStatusResult(toRecords(recs), "p2b@x");
    expect(result.requested_is_later_posting).toBe(true);
    expect(result.series.notes.some((n) => /different\s+title/.test(n))).toBe(true);
  });
});
