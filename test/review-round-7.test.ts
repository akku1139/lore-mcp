import { describe, expect, it } from "./harness.ts";
import { recordOf, type ThreadRecord } from "../src/lore/records.ts";
import { patchStatusResult, seriesResult } from "../src/lore/analysis.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: "Dev", address: "dev@x" }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const toRecords = (ms: ParsedLoreMessage[]): ThreadRecord[] => ms.map((m, i) => recordOf(i, m));

describe("the series tool deduplicates archive copies of the cover letter", () => {
  it("one cover archived twice does not look like two linked covers", () => {
    const cover = msg("cov@x", "[PATCH v2 0/2] clk: alpha", "cover");
    const p1 = msg("a1@x", "[PATCH v2 1/2] clk: alpha one", "one", "cov@x", "<cov@x>");
    const p2 = msg("a2@x", "[PATCH v2 2/2] clk: alpha two", "two", "a1@x", "<cov@x> <a1@x>");
    const records = toRecords([cover, p1, p2, { ...cover }]);
    const series = seriesResult(records, "a1@x");
    expect(series.cover_letter?.message_id).toBe("cov@x");
    expect(series.notes.join(" ")).not.toMatch(/cover letters/);
    expect(series.patches).toHaveLength(2);
  });
});

describe("an unnumbered single patch resent", () => {
  it("reports the first posting with the same title and version, not target null", () => {
    const first = msg("u1@x", "[PATCH] drop dead code", "Drop it.");
    const resend = msg("u1b@x", "[PATCH] drop dead code", "Drop it, again.");
    const result = patchStatusResult(toRecords([first, resend]), "u1b@x");
    expect(result.target).not.toBeNull();
    expect(result.requested_is_later_posting).toBe(true);
    expect(result.status_message_id).toBe("u1@x");
  });
});

describe("a bulleted remark before a diff is prose", () => {
  it("'- Please fix the locking in v2.' before a diff block still counts as a change request", () => {
    const patch = msg("p3@x", "[PATCH net 1/1] foo: fix", "Fix it.");
    const reply = msg("r3@x", "Re: [PATCH net 1/1] foo: fix",
      "- Please fix the locking in v2.\n\nHere is the proposed change:\n\ndiff --git a/foo.c b/foo.c\n--- a/foo.c\n+++ b/foo.c\n@@ -1 +1 @@\n-old\n+new",
      "p3@x");
    expect(patchStatusResult(toRecords([patch, reply]), "p3@x").target?.state).toBe("changes_requested");
  });

  it("a '+' line inside a diff block is not a verdict", () => {
    const patch = msg("p4@x", "[PATCH net 1/1] foo: fix", "Fix it.");
    const reply = msg("r4@x", "Re: [PATCH net 1/1] foo: fix",
      "diff --git a/foo.c b/foo.c\n@@ -1 +1 @@\n+ *    rejected.\n-old\n+new", "p4@x");
    expect(patchStatusResult(toRecords([patch, reply]), "p4@x").target?.state).toBe("posted");
  });
});

describe("applied notices are counted only for the series they link to", () => {
  it("a notice for series B does not mark series A's same-titled patch applied", () => {
    const ca = msg("ca@x", "[PATCH v2 0/1] clk: alpha", "cover A");
    const a1 = msg("a1@x", "[PATCH v2 1/1] clk: same title", "A", "ca@x", "<ca@x>");
    const cb = msg("cb@x", "[PATCH v2 0/1] gpio: beta", "cover B");
    const b1 = msg("b1@x", "[PATCH v2 1/1] clk: same title", "B", "cb@x", "<cb@x>");
    const notice = msg("nb@x", "Applied to gpio-next", "Applied, thanks!\n\n[1/1] clk: same title\ncommit: " + "c".repeat(40), null, "<cb@x> <b1@x>");
    const records = toRecords([ca, a1, cb, b1, notice]);
    expect(patchStatusResult(records, "b1@x").target?.state).toBe("applied");
    expect(patchStatusResult(records, "a1@x").target?.state).toBe("posted");
  });
});
