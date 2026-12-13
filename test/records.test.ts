import { describe, expect, it } from "./harness.ts";
import { mentionedPatchNumbers, parseSubject, recordOf, referencesOf, trailersOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { looksLikeBareBase64 } from "../src/lore/email.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";


const msg = (id: string, from: [string, string], subject: string, body: string, inReplyTo: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: from[0], address: from[1] }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: null, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});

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
    const r = recordOf(0, base("> Applied, thanks!\ndiff --git a/x b/x\n+ *    rejected.\n+queued\nWhat about this?"));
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

describe("edge cases from real threads", () => {
  const body = (text: string) => msg("e@x", ["Reviewer", "r@x"], "Re: [PATCH] foo", text, "p@x");

  it("recognises 'Applied.  Thanks!' (period, then thanks)", () => {
    expect(recordOf(0, body("Applied.  Thanks!")).verdicts.map((v) => v.verdict)).toEqual(["applied"]);
    expect(recordOf(0, body("Applied. Thanks")).verdicts.map((v) => v.verdict)).toEqual(["applied"]);
    expect(recordOf(0, body("Applied.")).verdicts.map((v) => v.verdict)).toEqual(["applied"]);
  });

  it("recognises the hyphenated Patchwork form 'pw-bot: changes-requested'", () => {
    expect(recordOf(0, body("pw-bot: changes-requested")).verdicts.map((v) => v.verdict)).toEqual(["changes_requested"]);
    expect(recordOf(0, body("Changes requested by the maintainer")).verdicts.map((v) => v.verdict)).toEqual(["changes_requested"]);
  });

  it("takes an abbreviated kernel.org commit from a /c/ link", () => {
    const r = recordOf(0, body("Applied, thanks!\nhttps://git.kernel.org/lee/leds/c/0e99ba6ce299"));
    expect(r.verdicts[0]!.commit).toBe("0e99ba6ce299");
  });

  it("takes an abbreviated commit from a 'commit:' line in a per-patch notice", () => {
    const r = recordOf(0, body("Applied to 'for-next', thanks!\n\n[1/2] leds: fix one\n        commit: 0e99ba6ce299\n[2/2] leds: fix two\n        commit: 1234567890ab"));
    expect(r.applied_list.map((e) => e.commit)).toEqual(["0e99ba6ce299", "1234567890ab"]);
    expect(r.applied_list[0]!.branch).toBe("for-next");
  });
});

describe("real-world subject tag orders", () => {
  it("reads version and position from [PATCH RFC RESEND bluetooth-next v24 105/120]", () => {
    expect(parseSubject("[PATCH RFC RESEND bluetooth-next v24 105/120] Bluetooth: x")).toMatchObject({
      isPatch: true, version: 24, index: 105, total: 120, versionTag: 24
    });
  });
  it("reads [PATCH RESEND net-next v15 14/15]", () => {
    expect(parseSubject("[PATCH RESEND net-next v15 14/15] net: y")).toMatchObject({ version: 15, index: 14, total: 15 });
  });
  it("copes with a flood of flags: [PATCH DO NOT MERGE RFC RFT RESEND drm-misc-next v32 100/100]", () => {
    expect(parseSubject("[PATCH DO NOT MERGE RFC RFT RESEND drm-misc-next v32 100/100] drm: z")).toMatchObject({
      isPatch: true, version: 32, index: 100, total: 100
    });
  });
  it("does not read a version out of a branch name like v6.12", () => {
    expect(parseSubject("[PATCH net-next v6.12 2/3] net: q")).toMatchObject({ version: 1, index: 2, total: 3 });
  });
  it("keeps a dotted revision like v2.1 out of version 1", () => {
    // Folding "v2.1" into version 1 made a revision look like an original posting, so a v1 reply was
    // counted as evidence for it.
    expect(parseSubject("[PATCH v2.1 1/3] foo")).toMatchObject({ version: 2, versionTag: 2, index: 1, total: 3 });
  });
});

describe("a quoted [PATCH] inside a discussion subject is not a posting", () => {
  it("History of const ... (was: [PATCH v1 02/19] ...) is not a patch", () => {
    expect(parseSubject("History of const in C++, C89, and POSIX.1-1988 (was: [PATCH v1 02/19] man/man2/access.2: HISTORY)"))
      .toMatchObject({ isPatch: false, index: null });
  });
  it("leading tags still count, including several before the PATCH tag", () => {
    expect(parseSubject("[RFC] [PATCH v2 3/4] x")).toMatchObject({ isPatch: true, index: 3, total: 4, version: 2 });
  });
});
describe("patch numbers a mail mentions", () => {
  it("does not read a version range, a date or a path as a patch position", () => {
    // "6.12/6.13" and "2024/01/02" are not patch positions, but matching them made a review look
    // like it talked about another patch, which dropped its Reviewed-by from the attribution.
    expect(mentionedPatchNumbers(["This is needed for 6.12/6.13"])).toEqual([]);
    expect(mentionedPatchNumbers(["I looked at 2024/01/02"])).toEqual([]);
    expect(mentionedPatchNumbers(["see https://lore.kernel.org/all/1/2"])).toEqual([]);
    expect(mentionedPatchNumbers(["patch 2/2 looks good"])).toEqual([2]);
  });
});

describe("a clause that names a patch position with spaces", () => {
  it("reads 'patch 1 / 2' as patch 1 of 2, not as patches 1 and 2", () => {
    // Splitting on whitespace made ["1", "/", "2"] and withdrew both patches of the series.
    const cover = msg("c@example.com", ["Dev", "d@x"], "[PATCH 0/2] leds: fix", "cover");
    const one = msg("p1@example.com", ["Dev", "d@x"], "[PATCH 1/2] leds: one", "one", "c@example.com");
    const two = msg("p2@example.com", ["Dev", "d@x"], "[PATCH 2/2] leds: two", "two", "c@example.com");
    const drop = msg("w@example.com", ["Rev", "r@x"], "Re: [PATCH 1/2] leds: one", "Please drop patch 1 / 2.\n", "p1@example.com");
    const records = [cover, one, two, drop].map((m, i) => recordOf(i, m));
    const statuses = patchStatusesOf(records, buildSeries(records, "p1@example.com")).patches;
    expect(statuses.map((p) => p.state)).toEqual(["withdrawn", "posted"]);
  });
});
