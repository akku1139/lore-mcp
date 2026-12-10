import { describe, expect, it } from "vitest";
import { parseSubject, recordOf, referencesOf, trailersOf } from "../src/lore/records";
import { looksLikeBareBase64 } from "../src/lore/email";
import type { ParsedLoreMessage } from "../src/lore/types";

describe("subject parsing", () => {
  it("reads version, number and total from patch tags", () => {
    const s = parseSubject("[PATCH v3 2/5] clk: fix unwind");
    expect(s).toMatchObject({ isPatch: true, isReply: false, version: 3, index: 2, total: 5, isCover: false, clean: "clk: fix unwind" });
  });
  it("treats a reply that quotes the tag as not a patch", () => {
    const s = parseSubject("Re: [PATCH v3 2/5] clk: fix unwind");
    expect(s).toMatchObject({ isPatch: false, isReply: true });
  });
  it("recognises a cover letter and an unnumbered patch", () => {
    expect(parseSubject("[RFC PATCH v2 0/3] intro")).toMatchObject({ isCover: true, version: 2, index: 0, total: 3 });
    expect(parseSubject("[PATCH] drop dead code")).toMatchObject({ isPatch: true, index: null, version: 1 });
  });
});

describe("message facts", () => {
  const base = (body: string, extra: Partial<ParsedLoreMessage> = {}): ParsedLoreMessage => ({
    message_id: "<r1@x>", subject: "Re: [PATCH 1/2] foo", from: { name: "A", address: "a@x.org" }, sender: null,
    to: [], cc: [], date: null, in_reply_to: "<p1@x>", references: "<p1@x> <c@x>", mailing_list: null, headers: [],
    content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
    body_note: null, body, body_truncated: false, attachments: [], ...extra
  });

  it("extracts Message-IDs from a References header", () => {
    expect(referencesOf("<p1@x> <c@x>")).toEqual(["p1@x", "c@x"]);
  });

  it("ignores quoted text and diff lines for verdicts and questions", () => {
    const r = recordOf(0, base("> Applied, thanks!\n+ *    rejected.\n+queued\nWhat about this?"));
    expect(r.verdicts).toEqual([]);
    expect(r.questions).toEqual(["What about this?"]);
  });

  it("accepts status-line verdicts only", () => {
    expect(recordOf(0, base("Applied, thanks!")).verdicts.map((v) => v.verdict)).toEqual(["applied"]);
    expect(recordOf(0, base("Applied to 'for-next', thanks")).verdicts[0]).toMatchObject({ verdict: "applied", branch: "for-next" });
    expect(recordOf(0, base("I have applied everything I could")).verdicts).toEqual([]);
    expect(recordOf(0, base("queued while KUnit frees sdev?")).verdicts).toEqual([]);
    expect(recordOf(0, base("Queued to for-next")).verdicts.map((v) => v.verdict)).toEqual(["queued"]);
    expect(recordOf(0, base("Nacked-by: Someone <s@x>")).verdicts.map((v) => v.verdict)).toEqual(["rejected"]);
  });

  it("extracts a commit id from an applied line", () => {
    const sha = "c88084027d0e922dd925b96e5a0d184ba04a8f43";
    expect(recordOf(0, base(`Applied, thanks!\nhttps://git.kernel.org/linus/${sha}`)).verdicts[0]!.commit).toBe(sha);
  });

  it("reads trailers from the author's own lines only", () => {
    const t = trailersOf(["Signed-off-by: A <a@x>", "> Reviewed-by: B <b@x>", "Reviewed-by: C <c@x>"]);
    expect(t.map((x) => x.name)).toEqual(["Signed-off-by", "Reviewed-by"]);
  });

  it("detects bare Base64 bodies but not prose", () => {
    expect(looksLikeBareBase64("SGkgTHVrYSwKCkhvcGUgeW91IGFyZSBmZWVsaW5nIGJldHRlciBub3csIGFuZCBubyBydXNoIGF0")).toBe(true);
    expect(looksLikeBareBase64("Hi Luka,\n\nSorry for the misencoded previous message")).toBe(false);
  });
});
