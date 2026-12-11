import { describe, expect, it } from "vitest";
import { recordOf, type ThreadRecord } from "../src/lore/records";
import { patchStatusResult, summaryResult } from "../src/lore/analysis";
import type { ParsedLoreMessage } from "../src/lore/types";

const msg = (id: string, subject: string, body: string, inReplyTo: string | null = null, refs: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: "Reviewer", address: "rev@x" }, sender: null, to: [], cc: [],
  date: null, in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: refs, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const toRecords = (ms: ParsedLoreMessage[]): ThreadRecord[] => ms.map((m, i) => recordOf(i, m));

const patchThread = (reply: ParsedLoreMessage) => toRecords([
  msg("p1@x", "[PATCH net 1/1] usb: gadget: fix the thing", "Fix the thing."),
  reply
]);

describe("mail-format remarks are not change requests (production false positives)", () => {
  it("'Please fix your email quoting.' does not mark the patch changes_requested", () => {
    const records = patchThread(msg("r1@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing", "Please fix your email quoting.", "p1@x"));
    expect(patchStatusResult(records, "p1@x").target?.state).toBe("posted");
  });

  it("'Please fix your email client to not top-post or send html email.' is not a change request", () => {
    const records = patchThread(msg("r2@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing",
      "Please fix your email client to not top-post or send html email.", "p1@x"));
    expect(patchStatusResult(records, "p1@x").target?.state).toBe("posted");
  });

  it("'Please fix your email setup, preferably using git send-email' is not a change request", () => {
    const records = patchThread(msg("r3@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing",
      "Please fix your email setup, preferably using git send-email.", "p1@x"));
    expect(patchStatusResult(records, "p1@x").target?.state).toBe("posted");
  });

  it("'Please, please fix your mailer.' in a pull request thread does not appear as a decision", () => {
    const pull = msg("gp@x", "[GIT PULL] Ux500 powerdomain DTS changes for v7.5", "Please pull these.");
    const reply = msg("gr@x", "Re: [GIT PULL] Ux500 powerdomain DTS changes for v7.5", "Please, please fix your mailer.", "gp@x");
    const s = summaryResult(toRecords([pull, reply]), "gp@x");
    expect(s.decisions).toEqual([]);
  });

  it("a real change request about the patch still counts", () => {
    const records = patchThread(msg("r4@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing", "Please fix the subject prefix and resend.", "p1@x"));
    expect(patchStatusResult(records, "p1@x").target?.state).toBe("changes_requested");
  });

  it("a format remark and a real code request in one message: only the code request counts", () => {
    const records = patchThread(msg("r5@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing",
      "Please fix your email setup, preferably using git send-email.\n\nAlso, needs a v2 with the locking fixed.", "p1@x"));
    expect(patchStatusResult(records, "p1@x").target?.state).toBe("changes_requested");
  });
});

describe("a generic id= link is not a commit", () => {
  it("a documentation tree link with ?id=<sha> gives no applied commit", () => {
    const sha = "292ac9b693fa0ccb541abb54c60a8507507ce364";
    const reply = msg("kvm@x", "Re: [PATCH net 1/1] usb: gadget: fix the thing",
      `Please fix the commit message.\nhttps://git.kernel.org/tree/Documentation/process/maintainer.rst?id=${sha}#n75`, "p1@x");
    const records = patchThread(reply);
    const verdict = records[1]!.verdicts.find((v) => v.verdict === "changes_requested");
    expect(verdict?.commit ?? null).toBeNull();
  });
});

describe("timeline kinds for top-level postings", () => {
  it("a top-level GIT PULL, ANNOUNCE and discussion are not replies", () => {
    const records = toRecords([
      msg("gp@x", "[GIT PULL] gpio fixes for v7.4-rc7", "Please pull."),
      msg("an@x", "[ANNOUNCE] 5.10.275-rt171", "Released."),
      msg("di@x", "[Discussion] Live Patch Loading Tools after kpatch-era", "Thoughts?")
    ]);
    const kinds = summaryResult(records, "gp@x").timeline.map((t) => t.kind);
    expect(kinds).toEqual(["pull_request", "announcement", "other"]);
  });

  it("a reply to a pull request is a reply, and a [PATCH] pull request is still a patch", () => {
    const records = toRecords([
      msg("pr@x", "[PATCH net 0/4] pull request: fixes for ovpn", "cover"),
      msg("rp@x", "Re: [GIT PULL] x", "Pulled, thanks.", "pr@x")
    ]);
    expect(summaryResult(records, "pr@x").timeline.map((t) => t.kind)).toEqual(["cover", "reply"]);
  });
});
