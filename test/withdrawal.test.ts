import { describe, expect, it } from "vitest";
import { recordOf } from "../src/lore/records";
import { buildSeries } from "../src/lore/series";
import { patchStatusesOf } from "../src/lore/status";
import { summarizeThread } from "../src/lore/summary";
import type { ParsedLoreMessage } from "../src/lore/types";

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

const WITHDRAWAL_BODY = `Hi all,

I just noticed that a nearly identical patch was already posted last
month and NAKed by Peter due to upcoming userspace IBT support [1].

Please ignore and drop this series. Sorry for the noise!

Out of curiosity, with userspace IBT in mind, is the expected direction
for userspace tracers (perf, libbpf, etc.) to place function-entry
uprobes past ENDBR (+4), or for the kernel to eventually reject/adjust
probes on ENDBR (similar to kprobes)?

[1] https://lore.kernel.org/all/20261112-uprobe-endbr-v1-1-284a47a5ae3e@gmail.com/

Thanks,
Zhengyi
`;

const threadMessages = (): ParsedLoreMessage[] => [
  mail(COVER, "[PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", "Cover letter.\n"),
  mail(P1, "[PATCH 1/2] uprobes/x86: Emulate ENDBR as NOP", "Arch/x86/kernel/uprobes.c | 30 ++++++++++--\n", { inReplyTo: COVER }),
  mail(P2, "[PATCH 2/2] selftests/bpf: Add uprobe trigger benchmarks on ENDBR64", "tools/testing/selftests/bpf | 36 +++++---\n", { inReplyTo: COVER }),
  // The withdrawal: its parent was never archived, so In-Reply-To and References hold only a ghost ID.
  mail(WITHDRAWAL, "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", WITHDRAWAL_BODY, {
    inReplyTo: GHOST, references: `<${GHOST}>`, date: "2026-12-13T10:11:21Z"
  }),
  mail(DAVID, "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP", "Did you consider detecting the ENDBR when adding the uprobe itself?\n", {
    inReplyTo: COVER, from: ["David Laight", "david.laight.linux@gmail.com"], date: "2026-12-13T10:23:15Z"
  }),
  mail(FOLLOW_UP, "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
    "I have withdrawn this series in another reply, which may not show up\non the list.\n\nBest regards,\nZhengyi\n", {
      inReplyTo: DAVID, date: "2026-12-13T13:40:26Z"
    })
];

describe("a series withdrawn in a mail that answers a missing message", () => {
  const records = threadMessages().map((message, index) => recordOf(index, message));
  const series = buildSeries(records, COVER);
  const statuses = patchStatusesOf(records, series);

  it("reads the withdrawal for what it is", () => {
    const withdrawal = records.find((r) => r.message_id === WITHDRAWAL)!;
    expect(withdrawal.verdicts.map((v) => v.verdict)).toContain("withdrawn");
    expect(withdrawal.verdicts[0]!.line).toMatch(/ignore and drop this series/);
  });

  it("withdraws both patches of the series, not just the one whose title matches", () => {
    expect(statuses.patches.map((p) => p.state)).toEqual(["withdrawn", "withdrawn"]);
    for (const patch of statuses.patches) {
      expect(patch.evidence.some((e) => e.message_id === WITHDRAWAL && e.attribution === "series_reply")).toBe(true);
    }
  });

  it("keeps the technical question the same mail asks", () => {
    const summary = summarizeThread(records, series, COVER, statuses.patches);
    const question = summary.open_questions.find((q) => q.message_id === WITHDRAWAL);
    expect(question?.question).toMatch(/^Out of curiosity, with userspace IBT in mind, is the expected direction/);
    // The withdrawal is a decision, not a question, even though the mail asks one.
    const entry = summary.timeline.find((t) => t.message_id === WITHDRAWAL)!;
    expect(entry.kind).toBe("decision");
    expect(summary.decisions.map((d) => `${d.verdict}:${d.message_id}`)).toContain(`withdrawn:${WITHDRAWAL}`);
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

  it("still reads 'drop this patch' as a withdrawal of that patch only", () => {
    const withdrawal = mail("w@example.com", "Re: [PATCH 0/2] uprobes/x86: Emulate ENDBR as NOP",
      "Please drop this patch, the series continues.\n", { inReplyTo: P1 });
    const records = [cover, p1, p2, withdrawal].map((message, index) => recordOf(index, message));
    const report = patchStatusesOf(records, buildSeries(records, P1));
    expect(report.patches.map((p) => p.state)).toEqual(["withdrawn", "posted"]);
  });
});
