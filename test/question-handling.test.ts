import { describe, expect, it } from "./harness.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { summarizeThread } from "../src/lore/summary.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const msg = (
  id: string,
  from: [string, string],
  subject: string,
  body: string,
  options: { inReplyTo?: string | null; references?: string | null; date?: string } = {}
): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: from[0], address: from[1] }, sender: null, to: [], cc: [],
  date: options.date ?? "2026-12-13T00:00:00Z",
  in_reply_to: options.inReplyTo ? `<${options.inReplyTo}>` : null,
  references: options.references ?? null,
  mailing_list: null, headers: [], content_type: null, transfer_encoding: null, charset: null,
  body_decoding: "as-is", body_undecodable: false, body_note: null, body, body_truncated: false, attachments: []
});

const recordsOf = (messages: ParsedLoreMessage[]) => messages.map((message, index) => recordOf(index, message));

/** Ensure the applied notice really marks the series applied, so "possibly_answered" is reachable. */
function appliedSeries() {
  const cover = msg("cover@x", ["Dev", "dev@x"], "[PATCH 0/2] foo: fix", "cover");
  // The cover and patch 1 share their clean subject, as "[PATCH 0/2] foo: fix" and "[PATCH 1/2] foo: fix" do.
  const p1 = msg("p1@x", ["Dev", "dev@x"], "[PATCH 1/2] foo: fix", "one", { inReplyTo: "cover@x" });
  const p2 = msg("p2@x", ["Dev", "dev@x"], "[PATCH 2/2] bar: other", "two", { inReplyTo: "cover@x" });
  const notice = msg("n@x", ["Maint", "m@x"], "Re: [PATCH 0/2] foo: fix",
    "Applied, thanks!\n\n[1/2] foo: fix\n        commit: " + "a".repeat(40) + "\n", { inReplyTo: "cover@x" });
  return { cover, p1, p2, notice };
}

describe("who a question belongs to", () => {
  it("does not hand a question asked of the cover letter to patch 1", () => {
    const { cover, p1, p2, notice } = appliedSeries();
    const question = msg("q@x", ["Rev", "rev@x"], "Re: [PATCH 0/2] foo: fix", "Is this safe for the series?",
      { inReplyTo: "cover@x" });
    const records = recordsOf([cover, p1, p2, notice, question]);
    const series = buildSeries(records, "p1@x");
    const statuses = patchStatusesOf(records, series).patches;
    expect(statuses.find((p) => p.index === 1)!.state).toBe("applied");

    const summary = summarizeThread(records, series, "p1@x", statuses);
    expect(summary.open_questions).toHaveLength(1);
    // Asked of the series: no single patch owns it, so nothing claims it was answered by p1 applying.
    expect(summary.open_questions[0]).toMatchObject({ message_id: "q@x", state: "unknown" });
  });

  it("still attributes a question about one patch to that patch", () => {
    const { cover, p1, p2, notice } = appliedSeries();
    const question = msg("q@x", ["Rev", "rev@x"], "Re: [PATCH 1/2] foo: fix", "Is the locking right here?",
      { inReplyTo: "p1@x" });
    const records = recordsOf([cover, p1, p2, notice, question]);
    const series = buildSeries(records, "p1@x");
    const statuses = patchStatusesOf(records, series).patches;
    const summary = summarizeThread(records, series, "p1@x", statuses);
    expect(summary.open_questions[0]).toMatchObject({ message_id: "q@x", state: "possibly_answered", evidence_message_id: "n@x" });
  });
});

describe("what closes a question", () => {
  const patch = msg("p@x", ["Dev", "dev@x"], "[PATCH 1/1] foo: fix", "body");

  const summaryWith = (question: ParsedLoreMessage, replies: ParsedLoreMessage[]) => {
    const records = recordsOf([patch, question, ...replies]);
    const series = buildSeries(records, "p@x");
    return summarizeThread(records, series, "p@x", patchStatusesOf(records, series).patches);
  };

  it("is not closed by a forward of someone else's mail", () => {
    const question = msg("q@x", ["Rev", "rev@x"], "Re: [PATCH 1/1] foo: fix", "Is this safe?", { inReplyTo: "p@x" });
    const forward = msg("f@x", ["Other", "o@x"], "Fwd: Re: [PATCH 1/1] foo: fix", "forwarding a reply\n", { inReplyTo: "q@x" });
    const summary = summaryWith(question, [forward]);
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions[0]?.state).toBe("open");
  });

  it("is closed by a reply that arrives later, whatever the archive order says", () => {
    const question = msg("q@x", ["Rev", "rev@x"], "Re: [PATCH 1/1] foo: fix", "Is this safe?",
      { inReplyTo: "p@x", date: "2026-12-13T10:00:00Z" });
    // Arrives first in the archive (index 2) but was written before the question: it cannot answer it.
    const earlier = msg("e@x", ["Dev", "dev@x"], "Re: [PATCH 1/1] foo: fix", "Looks fine.", { inReplyTo: "q@x", date: "2026-12-13T09:00:00Z" });
    expect(summaryWith(question, [earlier]).answered_questions).toEqual([]);

    // Written after the question but archived before it: it does answer it.
    const later = msg("l@x", ["Dev", "dev@x"], "Re: [PATCH 1/1] foo: fix", "Yes, it is.", { inReplyTo: "q@x", date: "2026-12-13T11:00:00Z" });
    const summary = summaryWith(question, [later]);
    expect(summary.answered_questions).toHaveLength(1);
    expect(summary.answered_questions[0]).toMatchObject({ message_id: "q@x", answered_by_message_id: "l@x" });
  });

  it("is not closed by a status notice answering the patch that asks it", () => {
    // "Applied, thanks!" is a notice, not an answer: the question stays possibly_answered with the
    // notice as evidence, instead of the summary claiming the maintainer answered a code question.
    const question = msg("q@x", ["Dev", "dev@x"], "[PATCH 1/1] foo: fix", "Should we drop the lock here?");
    const notice = msg("n@x", ["Maint", "m@x"], "Re: [PATCH 1/1] foo: fix",
      "Applied, thanks!\n\n[1/1] foo: fix\n        commit: " + "a".repeat(40) + "\n", { inReplyTo: "p@x" });
    const summary = summaryWith(question, [notice]);
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions[0]).toMatchObject({ state: "possibly_answered", evidence_message_id: "n@x" });
  });

  it("is not closed by a reply about a different patch of the series", () => {
    const cover = msg("c3@x", ["Dev", "dev@x"], "[PATCH 0/2] foo: fix", "cover");
    const one = msg("one@x", ["Dev", "dev@x"], "[PATCH 1/2] foo: one", "Should we drop the lock here?", { inReplyTo: "c3@x" });
    const two = msg("two@x", ["Dev", "dev@x"], "[PATCH 2/2] foo: two", "two", { inReplyTo: "c3@x" });
    const aboutTwo = msg("r3@x", ["Rev", "rev@x"], "Re: [PATCH 2/2] foo: two", "Looks fine to me.", { inReplyTo: "two@x" });
    const records = recordsOf([cover, one, two, aboutTwo]);
    const series = buildSeries(records, "one@x");
    const summary = summarizeThread(records, series, "one@x", patchStatusesOf(records, series).patches);
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions[0]).toMatchObject({ message_id: "one@x", state: "open" });
  });

  it("is not closed by the asker replying to themselves under another spelling of their address", () => {
    // Addresses are case-insensitive: "Ann@X.org" and "ann@x.org" are the same person.
    const question = msg("q@x", ["Ann", "Ann@X.org"], "[PATCH 1/1] foo: fix", "Is this safe?", { inReplyTo: "p@x" });
    const selfReply = msg("a@x", ["Ann", "ann@x.org"], "Re: [PATCH 1/1] foo: fix", "Adding the trace I promised.", { inReplyTo: "q@x" });
    const summary = summaryWith(question, [selfReply]);
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions[0]?.state).toBe("open");
  });
});
