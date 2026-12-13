import { beforeAll, describe, expect, it, vi } from "./harness.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { summarizeThread } from "../src/lore/summary.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";
import { fixture, threadFixture } from "./fixtures.ts";
import { loadThreadPage, loadThreadRecords } from "../src/lore/client.ts";

/**
 * The uprobes/x86 ENDBR series (lore.kernel.org), whose withdrawal mail was not read as a
 * withdrawal. Message-IDs, subjects, dates and the withdrawal body are the real ones; the mail it
 * answers was never archived (lore answers 404 for the parent), and the patch bodies are shortened
 * because only the replies decide anything here.
 */
const COVER = "20261213-uprobe-endbr-v1-0-fc7927b91c41@s.mail.nagoya-u.ac.jp";
const P1 = "20261213-uprobe-endbr-v1-1-fc7927b91c41@s.mail.nagoya-u.ac.jp";
const P2 = "20261213-uprobe-endbr-v1-2-fc7927b91c41@s.mail.nagoya-u.ac.jp";
const WITHDRAWAL = "OS7P286MB77628F88BD112B5F07D1558398512@OS7P286MB7762.JPNP286.PROD.OUTLOOK.COM";
const DAVID = "20261213102315.73cf36b3@pumpkin";
const FOLLOW_UP = "OS7P286MB7762220945023E9A2207F47D98512@OS7P286MB7762.JPNP286.PROD.OUTLOOK.COM";
/** The parent the withdrawal answers; lore has no such message. */
const GHOST = "20261213-uprobe-endbr-v1-0-ec0c9b2a0183@s.mail.nagoya-u.ac.jp";

const AUTHOR = "ZHANG Zhengyi";
const AUTHOR_EMAIL = "zhang.zhengyi.b1@s.mail.nagoya-u.ac.jp";

const mail = (
  id: string,
  subject: string,
  body: string,
  options: { inReplyTo?: string | null; references?: string | null; from?: [string, string]; date?: string } = {}
): ParsedLoreMessage => ({
  message_id: `<${id}>`,
  subject,
  from: { name: (options.from ?? [AUTHOR, AUTHOR_EMAIL])[0], address: (options.from ?? [AUTHOR, AUTHOR_EMAIL])[1] },
  sender: null, to: [], cc: [],
  date: options.date ?? "2026-12-12T23:02:18Z",
  in_reply_to: options.inReplyTo ? `<${options.inReplyTo}>` : null,
  references: options.references ?? null,
  mailing_list: null, headers: [], content_type: null, transfer_encoding: null, charset: null,
  body_decoding: "as-is", body_undecodable: false, body_note: null, body, body_truncated: false, attachments: []
});

describe("a series withdrawn in a mail that answers a missing message", () => {
  // The real thread, as saved from lore.kernel.org (test/fixtures/uprobe-endbr-withdrawn.mbox.gz):
  // nine archived copies, six distinct messages, and a withdrawal whose parent the archive lacks.
  let records: ReturnType<typeof recordOf>[] = [];
  beforeAll(async () => {
    records = (await threadFixture("uprobe-endbr-withdrawn.mbox.gz")).map((message, index) => recordOf(index, message));
  });

  it("withdraws both patches of the series, from both withdrawal mails", async () => {
    const series = buildSeries(records, COVER);
    const statuses = patchStatusesOf(records, series);
    expect(statuses.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
    for (const patch of statuses.patches) {
      const ids = patch.evidence.map((e) => e.message_id);
      expect(ids).toContain(WITHDRAWAL);
      expect(ids).toContain(FOLLOW_UP);
      expect(patch.evidence.every((e) => e.attribution === "series_reply")).toBe(true);
    }
  });

  it("keeps the technical question the same mail asks, while the mail is a decision", async () => {
    const series = buildSeries(records, COVER);
    const statuses = patchStatusesOf(records, series);
    const summary = summarizeThread(records, series, COVER, statuses.patches);
    const question = summary.open_questions.find((q) => q.message_id === WITHDRAWAL);
    expect(question?.question).toMatch(/^Out of curiosity, with userspace IBT in mind, is the expected direction/);
    const entry = summary.timeline.find((t) => t.message_id === WITHDRAWAL)!;
    expect(entry.kind).toBe("decision");
    expect(summary.decisions.map((d) => `${d.verdict}:${d.message_id}`)).toContain(`withdrawn:${WITHDRAWAL}`);
  });

  it("does not read the withdrawal as a question about the cover letter only", () => {
    const withdrawal = records.find((r) => r.message_id === WITHDRAWAL)!;
    expect(withdrawal.verdicts[0]).toMatchObject({ verdict: "withdrawn", scope: "series" });
    expect(withdrawal.in_reply_to).toBe(GHOST); // the parent is not in the archive
    expect(withdrawal.references).toEqual([GHOST]);
  });
});

describe("telling a withdrawal from a question about withdrawing", () => {
  const cover = mail(COVER, "[PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", "Cover.\n");
  const p1 = mail(P1, "[PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP", "patch\n", { inReplyTo: COVER });
  const p2 = mail(P2, "[PATCH 2/2] selftests/bpf: Add uprobe trigger benchmarks on ENDBR64", "patch\n", { inReplyTo: COVER });

  const verdictsOf = (body: string): string[] =>
    recordOf(0, mail("r@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", body)).verdicts.map((v) => v.verdict);

  it("does not read a question as a withdrawal", () => {
    expect(verdictsOf("Should I drop this series, or respin it?\n")).toEqual([]);
  });

  it("does not read 'no need to drop it' as a withdrawal", () => {
    expect(verdictsOf("There is no need to drop this series, it can stay.\n")).toEqual([]);
    expect(verdictsOf("Please don't drop this series.\n")).toEqual([]);
  });

  it("recognizes the phrasings a withdrawal actually uses", () => {
    for (const body of [
      "Please ignore and drop this series. Sorry for the noise!",
      "I'm withdrawing this series; the approach is wrong.",
      "Please disregard these patches.",
      "Scrap this series, I will redo it.",
      "I am no longer pursuing this approach.",
      "This series has been withdrawn."
    ]) {
      expect(verdictsOf(`${body}\n`), body).toContain("withdrawn");
    }
    for (const body of [
      "I would not drop this series over that.",
      "No need to withdraw this series yet.",
      "Why did you drop this series?"
    ]) {
      expect(verdictsOf(`${body}\n`), body).toEqual([]);
    }
  });

  it("scopes a withdrawal to the series only when the object is the series", () => {
    const scopeOf = (body: string): string | undefined =>
      recordOf(0, mail("r@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", body)).verdicts[0]?.scope;
    expect(scopeOf("Please ignore and drop this series.\n")).toBe("series");
    expect(scopeOf("Please drop this patch, the series continues.\n")).toBe("patch");
    expect(scopeOf("I have withdrawn this series in another reply.\n")).toBe("series");
  });

  it("keeps an explicit patch scope even when the mail answers the cover", () => {
    // The reviewer answers the cover (and references it), but says which patch is dropped.
    const withdrawal = mail("w@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this patch; the other patch can continue.\n",
      { inReplyTo: COVER, references: `<${COVER}>` });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "posted"]);
    expect(report.series_states).toEqual([]);
  });

  it("does not invent a scope when the phrase names nothing", () => {
    const withdrawal = mail("w2@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "I am no longer pursuing this.\n", { inReplyTo: COVER });
    const record = recordOf(0, withdrawal);
    expect(record.verdicts[0]).toMatchObject({ verdict: "withdrawn" });
    expect(record.verdicts[0]!.scope).toBeUndefined();
    // It answers the cover, so the series is what it is about - but that comes from its position in
    // the thread, not from a scope the text never gave.
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
  });

  it("does not read 'has not been withdrawn' as a withdrawal", () => {
    expect(verdictsOf("This series has not been withdrawn.\n")).toEqual([]);
    expect(verdictsOf("This series has not yet been withdrawn.\n")).toEqual([]);
    expect(verdictsOf("The patch was never withdrawn, it still applies.\n")).toEqual([]);
  });

  it("does not read a question that mentions 'withdrawn' as a withdrawal", () => {
    expect(verdictsOf("Should this series be withdrawn?\n")).toEqual([]);
    expect(verdictsOf("Has this patch been withdrawn?\n")).toEqual([]);
  });

  it("does not read a negated withdrawal as a withdrawal", () => {
    for (const body of [
      "I'm not withdrawing this series.",
      "I won't withdraw this series.",
      "I do not think we should withdraw this series.",
      "There is no reason to drop this series."
    ]) {
      expect(verdictsOf(`${body}\n`), body).toEqual([]);
    }
  });

  it("judges each clause of a line on its own", () => {
    // A question later on the line does not cancel the withdrawal stated before it.
    expect(verdictsOf("I will drop this series, but should I retain patch 2?\n")).toEqual(["withdrawn"]);
    // A negation in the second sentence does not cancel the first one either.
    expect(verdictsOf("Please drop this series. I would not drop the other patch.\n")).toEqual(["withdrawn"]);
  });

  it("records the scope the text states, and nothing when it states none", () => {
    const scopeOf = (body: string) =>
      recordOf(0, mail("r@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", body)).verdicts[0]?.scope;
    expect(scopeOf("Please drop this patch.\n")).toBe("patch");
    expect(scopeOf("Please ignore and drop this series.\n")).toBe("series");
    expect(scopeOf("I am no longer pursuing this.\n")).toBeUndefined();
  });

  it("widens an explicit series scope even when it answers a single patch", () => {
    // The reverse of the case above: a mail in reply to patch 1 says it withdraws the series.
    const withdrawal = mail("w3@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "I'm withdrawing this series due to the IBT report.\n", { inReplyTo: P1 });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
    expect(report.patches[0]!.evidence.find((e) => e.message_id === "w3@example.com")?.attribution).toBe("series_reply");
  });

  it("attributes one mail's two verdicts separately", () => {
    // Before, the first verdict's scope decided the attribution of every verdict in the message, so
    // the final "withdraw this series" was read as patch-only.
    const withdrawal = mail("w4@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this patch.\nActually, withdraw this series.\n", { inReplyTo: COVER });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
    expect(report.patches[1]!.evidence.find((e) => e.message_id === "w4@example.com")?.attribution).toBe("series_reply");
  });

  it("widens an explicit series scope when the parent is missing and the subject names a patch", () => {
    // The parent is not archived and the subject is patch 2's title, which is not the cover's: the
    // scope in the text still says the whole series is withdrawn.
    const withdrawal = mail("w5@example.com", "Re: [PATCH 2/2] selftests/bpf: Add uprobe trigger benchmarks on ENDBR64",
      "Please ignore and drop this series. Sorry for the noise!\n", { inReplyTo: GHOST, references: `<${GHOST}>` });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
  });

  it("still reads 'drop this patch' as a withdrawal of that patch only", () => {
    const withdrawal = mail("w@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this patch, the series continues.\n", { inReplyTo: P1 });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "posted"]);
  });
});

describe("a thread view that depends on where lore roots it", () => {
  it("reads the wider view from the cover letter", async () => {
    // lore roots the thread at the message you name. This thread is missing a parent, so asking for
    // patch 1 returns eight archived copies (five messages) while the cover letter returns nine
    // (six) - the withdrawal is not in the patch-rooted view at all.
    const coverRooted = fixture("uprobe-endbr-withdrawn.mbox.gz");
    const patchRooted = fixture("uprobe-endbr-patch-rooted.mbox.gz");
    const patchUrl = encodeURIComponent(P1);
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const body = String(input).includes(patchUrl) ? patchRooted : coverRooted;
      return new Response(body.slice().buffer as ArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } });
    }));

    const { records } = await loadThreadRecords(P1);
    expect(records).toHaveLength(6);
    expect(records.map((r) => r.message_id)).toContain(WITHDRAWAL);

    const page = await loadThreadPage(P1, {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 50
    });
    expect(page.total_count).toBe(6);
    // The page and the records agree on the bare spelling, so one lookup works for both.
    expect(page.messages.map((m) => m.message_id)).toContain(WITHDRAWAL);
    vi.unstubAllGlobals();
  });
});

describe("real mails that are not about withdrawing this submission", () => {
  const load = async (name: string) => {
    const records = (await threadFixture(name)).map((message, index) => recordOf(index, message));
    const seen = new Set<string>();
    return records.filter((r) => {
      if (r.message_id === null) return true;
      if (seen.has(r.message_id)) return false;
      seen.add(r.message_id);
      return true;
    });
  };

  it("does not withdraw a U-Boot patch because its commit message mentions a withdrawn spec", async () => {
    // Patch 2's body says "Version 1.0 of the Firmware Handoff specification is withdrawn"; the reply
    // says "multiple withdrawn versions can coexist". Neither is about the patch.
    const records = await load("u-boot-bloblist.mbox.gz");
    const cover = records.find((r) => r.subject_info.isPatch && r.subject_info.index === 0)!.message_id!;
    const series = buildSeries(records, cover);
    const statuses = patchStatusesOf(records, series).patches;
    expect(statuses.map((p) => p.state)).toEqual(["applied", "applied"]);
    for (const patch of statuses) {
      expect(patch.states).not.toContain("withdrawn");
      expect(patch.evidence.every((e) => e.state !== "withdrawn")).toBe(true);
    }
    const summary = summarizeThread(records, series, cover, statuses);
    expect(summary.decisions.map((d) => d.verdict)).not.toContain("withdrawn");
  });

  it("withdraws exactly the patch a Thunderbolt mail names", async () => {
    // "I'll withdraw patch 1/2 and respin patch 2/2 (atlantic) as a standalone single-patch
    // submission to netdev." - the number says which patch, and patch 2 is only respun.
    const records = await load("thunderbolt-atlantic.mbox.gz");
    const cover = records.find((r) => r.subject_info.isPatch && r.subject_info.index === 0)!.message_id!;
    const series = buildSeries(records, cover);
    const statuses = patchStatusesOf(records, series).patches;
    const one = statuses.find((p) => p.index === 1)!;
    const two = statuses.find((p) => p.index === 2)!;
    expect(one.state).toBe("withdrawn");
    expect(one.evidence).toContainEqual(expect.objectContaining({
      state: "withdrawn",
      attribution: "named_patch",
      message_id: "3d1cc139-77a0-49aa-86c8-a723cd29b992@gmail.com"
    }));
    expect(two.state).toBe("posted");
    expect(two.states).not.toContain("withdrawn");
  });
});

describe("clause-level verdicts and series identity", () => {
  const cover = mail(COVER, "[PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", "Cover.\n");
  const p1 = mail(P1, "[PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP", "patch\n", { inReplyTo: COVER });
  const p2 = mail(P2, "[PATCH 2/2] selftests/bpf: Add uprobe trigger benchmarks on ENDBR64", "patch\n", { inReplyTo: COVER });

  it("collects every withdrawal on one physical line", () => {
    const verdicts = recordOf(0, mail("r@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this patch, actually withdraw this series.\n")).verdicts;
    expect(verdicts.map((v) => `${v.scope}:${(v.patches ?? []).join(",")}`)).toEqual(["patch:", "series:"]);
  });

  it("does not apply a named patch withdrawal to another series' patch of the same number", () => {
    // Two series of the same version in one thread, each with a patch 1. The mail withdraws beta's
    // patch 1/2; alpha's patch 1 must stay posted.
    const alphaCover = mail("ac@example.com", "[PATCH 0/2] alpha: fix", "cover a\n");
    const alpha1 = mail("a1@example.com", "[PATCH 1/2] alpha: one", "a1\n", { inReplyTo: "ac@example.com" });
    const alpha2 = mail("a2@example.com", "[PATCH 2/2] alpha: two", "a2\n", { inReplyTo: "ac@example.com" });
    const betaCover = mail("bc@example.com", "[PATCH 0/2] beta: fix", "cover b\n");
    const beta1 = mail("b1@example.com", "[PATCH 1/2] beta: one", "b1\n", { inReplyTo: "bc@example.com" });
    const beta2 = mail("b2@example.com", "[PATCH 2/2] beta: two", "b2\n", { inReplyTo: "bc@example.com" });
    const withdrawal = mail("w@example.com", "Re: [PATCH 1/2] beta: one", "Please withdraw patch 1/2.\n", { inReplyTo: "b1@example.com" });
    const records = [alphaCover, alpha1, alpha2, betaCover, beta1, beta2, withdrawal].map((message, index) => recordOf(index, message));

    const alpha = patchStatusesOf(records, buildSeries(records, "a1@example.com"));
    expect(alpha.patches.map((p) => p.state)).toEqual(["posted", "posted"]);
    expect(alpha.patches[0]!.evidence).toEqual([]);

    const beta = patchStatusesOf(records, buildSeries(records, "b1@example.com"));
    expect(beta.patches.map((p) => p.state)).toEqual(["withdrawn", "posted"]);
    expect(beta.patches[0]!.evidence[0]).toMatchObject({ attribution: "named_patch", message_id: "w@example.com" });
  });

  it("does not carry a series withdrawal into a same-titled series of the same version", () => {
    // Two v2 series whose subjects are identical (a rebase that kept the titles). series.ts keeps
    // them apart by linkage, so the withdrawal answering alpha's cover letter must not touch beta.
    const alphaCover = mail("ac2@example.com", "[PATCH v2 0/2] leds: fix things", "cover a\n");
    const alpha1 = mail("a12@example.com", "[PATCH v2 1/2] leds: fix things", "a1\n", { inReplyTo: "ac2@example.com" });
    const alpha2 = mail("a22@example.com", "[PATCH v2 2/2] leds: fix things", "a2\n", { inReplyTo: "ac2@example.com" });
    const betaCover = mail("bc2@example.com", "[PATCH v2 0/2] leds: fix things", "cover b\n");
    const beta1 = mail("b12@example.com", "[PATCH v2 1/2] leds: fix things", "b1\n", { inReplyTo: "bc2@example.com" });
    const beta2 = mail("b22@example.com", "[PATCH v2 2/2] leds: fix things", "b2\n", { inReplyTo: "bc2@example.com" });
    const drop = mail("drop@example.com", "Re: [PATCH v2 0/2] leds: fix things", "Please drop this series.\n", { inReplyTo: "ac2@example.com" });
    const records = [alphaCover, alpha1, alpha2, betaCover, beta1, beta2, drop].map((message, index) => recordOf(index, message));

    expect(patchStatusesOf(records, buildSeries(records, "a12@example.com")).patches.map((p) => p.state))
      .toEqual(["withdrawn", "withdrawn"]);
    expect(patchStatusesOf(records, buildSeries(records, "b12@example.com")).patches.map((p) => p.state))
      .toEqual(["posted", "posted"]);
  });

  it("does not use a named patch whose total is not this series' total", () => {
    // "patch 1/3" cannot be a patch of a two-patch series.
    const withdrawal = mail("w@example.com", "Re: [PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please withdraw patch 1/3.\n", { inReplyTo: P1 });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["posted", "posted"]);
    expect(withdrawal.subject).toBe("Re: [PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP");
  });

  it("does not let one series' withdrawal reach another series in the same thread", () => {
    const otherCover = mail("other-cover@example.com", "[PATCH 0/2] other: driver", "other cover\n");
    const otherPatch = mail("other-p1@example.com", "[PATCH 1/2] other: driver", "other patch\n", { inReplyTo: "other-cover@example.com" });
    const withdrawal = mail("w@example.com", "Re: [PATCH 0/2] other: driver", "Please drop this series.\n", { inReplyTo: "other-cover@example.com" });
    const records = [cover, p1, p2, otherCover, otherPatch, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["posted", "posted"]);
  });

  it("applies an explicit series withdrawal to a series that has no cover letter", () => {
    const withdrawal = mail("w@example.com", "Re: [PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this series.\n", { inReplyTo: P1 });
    const records = [p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const series = buildSeries(records, P1);
    expect(series.cover_letter).toBeNull();
    const report = patchStatusesOf(records, series);
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
  });

  it("judges applied and queued clause by clause", () => {
    const verdicts = recordOf(0, mail("r@example.com", "Re: [PATCH 1/2] foo", "Applied, but not queued.\n")).verdicts;
    expect(verdicts.map((v) => v.verdict)).toEqual(["applied"]);
  });

  it("does not read hedged, hypothetical or reported withdrawals as verdicts", () => {
    for (const body of [
      "I might withdraw this series.",
      "I wonder whether we should drop this series.",
      "This series was already withdrawn by the maintainer."
    ]) {
      expect(recordOf(0, mail("r@example.com", "Re: [PATCH 1/2] foo", `${body}\n`)).verdicts.map((v) => v.verdict), body).toEqual([]);
    }
  });

  it("does read 'not only' as the positive statement it is", () => {
    expect(recordOf(0, mail("r@example.com", "Re: [PATCH 1/2] foo", "Not only should we withdraw this series.\n"))
      .verdicts.map((v) => `${v.verdict}/${v.scope}`)).toEqual(["withdrawn/series"]);
  });
});
