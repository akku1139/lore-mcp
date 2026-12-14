import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { loadThreadPage, loadThreadRecords } from "../src/lore/client.ts";
import { recordOf } from "../src/lore/records.ts";
import { buildSeries } from "../src/lore/series.ts";
import { patchStatusesOf } from "../src/lore/status.ts";
import { summarizeThread } from "../src/lore/summary.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";

const encoder = new TextEncoder();
afterEach(() => vi.unstubAllGlobals());

const SEPARATOR = "From mboxrd@z Thu Jan  1 00:00:00 1970\n";

function stubThread(messages: string[]): void {
  const gz = new Uint8Array(gzipSync(encoder.encode(messages.map((m) => SEPARATOR + m).join(""))));
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(gz.slice().buffer as ArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } })
  ));
}

const message = (id: string, subject: string, body: string, inReplyTo: string | null = null): string =>
  `Message-ID: <${id}>\nSubject: ${subject}\nFrom: Venkat <venkat@example.com>\n` +
  `Date: Mon, 1 Dec 2026 00:00:00 +0000\n` +
  (inReplyTo ? `In-Reply-To: <${inReplyTo}>\n` : "") + `\n${body}\n`;

/** The body of a real automatic review (lore.kernel.org, sashiko-outbox-266533@kernel.org). */
const sashikoBody = readFileSync(new URL("./fixtures/sashiko-review.txt", import.meta.url), "utf8");

const parsed = (id: string, from: [string, string], subject: string, body: string, inReplyTo: string | null = null): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject, from: { name: from[0], address: from[1] }, sender: null, to: [], cc: [],
  date: "2026-12-13T09:00:00Z", in_reply_to: inReplyTo ? `<${inReplyTo}>` : null, references: null,
  mailing_list: null, headers: [], content_type: null, transfer_encoding: null, charset: null,
  body_decoding: "as-is", body_undecodable: false, body_note: null, body, body_truncated: false, attachments: []
});

describe("one mail archived by more than one list", () => {
  // lore's /all/ thread view holds a copy per inbox the mail reached; the same Message-ID appears
  // twice, and the summary used to count 9 while the thread page returned 14 entries.
  const cover = message("cover@example.com", "[PATCH 0/2] foo: fixes", "cover letter body");
  const patch1 = message("p1@example.com", "[PATCH 1/2] foo: one", "patch one", "cover@example.com");
  const patch2 = message("p2@example.com", "[PATCH 2/2] foo: two", "patch two", "cover@example.com");
  const reply = message("r1@example.com", "Re: [PATCH 1/2] foo: one", "Looks fine.\n\nReviewed-by: R <r@example.com>", "p1@example.com");

  it("counts and returns each message once in the thread page", async () => {
    // patch1 and the reply were each delivered twice (B4 Relay plus the list).
    stubThread([cover, patch1, patch1, patch2, reply, reply]);
    const page = await loadThreadPage("cover@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 50
    });
    expect(page.total_count).toBe(4);
    expect(page.returned_count).toBe(4);
    // Bare Message-IDs: the page, the records and every other tool must agree on the spelling, or a
    // caller joining two tools by id equality finds nothing.
    expect(page.messages.map((m) => m.message_id)).toEqual([
      "cover@example.com", "p1@example.com", "p2@example.com", "r1@example.com"
    ]);
    expect(page.messages.map((m) => m.index)).toEqual([0, 1, 2, 3]);
    expect(page.page_truncated).toBe(false);
  });

  it("paginates over distinct messages, so a cursor never repeats a copy", async () => {
    stubThread([cover, patch1, patch1, patch2, reply, reply]);
    const first = await loadThreadPage("cover@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 2
    });
    expect(first.messages.map((m) => m.message_id)).toEqual(["cover@example.com", "p1@example.com"]);
    expect(first.next_cursor).not.toBeNull();
    const second = await loadThreadPage("cover@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 2, cursor: first.next_cursor!
    });
    expect(second.offset).toBe(2);
    expect(second.messages.map((m) => m.message_id)).toEqual(["p2@example.com", "r1@example.com"]);
    expect(second.next_cursor).toBeNull();
  });

  it("gives the summary the same messages and indices as the page", async () => {
    stubThread([cover, patch1, patch1, patch2, reply, reply]);
    const page = await loadThreadPage("cover@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 50
    });
    const { records } = await loadThreadRecords("cover@example.com");
    expect(records.map((r) => r.index)).toEqual(page.messages.map((m) => m.index));
    expect(records.map((r) => r.message_id)).toEqual(page.messages.map((m) => m.message_id));

    const series = buildSeries(records, "cover@example.com");
    const statuses = patchStatusesOf(records, series).patches;
    const summary = summarizeThread(records, series, "cover@example.com", statuses);
    expect(summary.message_count).toBe(4);
    expect(summary.timeline.map((t) => t.index)).toEqual([0, 1, 2, 3]);
  });
});

describe("questions that wrap over several lines", () => {
  it("keeps the sentence the question starts with", () => {
    const record = recordOf(0, parsed("q@example.com", ["A", "a@example.com"], "Re: [PATCH 1/1] foo: fix", sashikoBody));
    expect(record.questions).toEqual([
      "Does reusing mtk_smi_sub_common_mt8195 omit the required gals1 clock for mediatek,mt6983-smi-sub-common?"
    ]);
  });

  it("does not glue a question onto the sentence before it", () => {
    const body = "Applied to for-next, thanks.\n\nWhat about the locking here?";
    expect(recordOf(0, parsed("q@example.com", ["A", "a@example.com"], "Re: [PATCH] foo", body)).questions)
      .toEqual(["What about the locking here?"]);
  });

  it("starts a new question at a bullet", () => {
    const body = "Two things:\n- is this needed?\n- what about v2?";
    expect(recordOf(0, parsed("q@example.com", ["A", "a@example.com"], "Re: [PATCH] foo", body)).questions)
      .toEqual(["is this needed?", "what about v2?"]);
  });
});

describe("an automatic review is a review", () => {
  const cover = parsed("cover@example.com", ["Dev", "dev@example.com"], "[PATCH 0/1] memory: mtk-smi: Add MT6983 support", "cover");
  const patch = parsed("p@example.com", ["Dev", "dev@example.com"], "[PATCH 1/1] memory: mtk-smi: Add MT6983 support", "patch body");
  const review = parsed(
    "sashiko@example.com", ["", "sashiko-bot@kernel.org"],
    "Re: [PATCH 1/1] memory: mtk-smi: Add MT6983 support", sashikoBody, "p@example.com"
  );

  it("is read as a review report with its severities", () => {
    const record = recordOf(2, review);
    expect(record.review_report).toEqual({ findings: 1, severities: { critical: 0, high: 1, medium: 0, low: 0 } });
  });

  it("reaches the patch status instead of leaving it 'posted' with no reviews", () => {
    const records = [cover, patch, review].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@example.com");
    const status = patchStatusesOf(records, series).patches[0]!;
    expect(status.state).toBe("under_review");
    expect(status.reviews).toHaveLength(1);
    expect(status.reviews[0]).toMatchObject({
      kind: "ai_review",
      message_id: "sashiko@example.com",
      name: "AI review",
      severities: { high: 1 }
    });
    expect(status.reviews[0]!.value).toMatch(/1 finding: critical 0, high 1/);
  });

  it("records a zero-finding completion as review history without marking it under_review", () => {
    const clean = parsed("clean@example.com", ["Sashiko", "sashiko-bot@kernel.org"],
      "Re: [PATCH 1/1] memory: mtk-smi: Add MT6983 support",
      "Sashiko has reviewed this patch and found no issues.", "p@example.com");
    const records = [cover, patch, clean].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@example.com");
    const status = patchStatusesOf(records, series).patches[0]!;
    expect(status.reviews).toHaveLength(1);
    expect(status.reviews[0]).toMatchObject({ kind: "ai_review", clean: true, value: "no issues found" });
    expect(status.state).toBe("posted");
  });

  it("is not called a question in the timeline", () => {
    const records = [cover, patch, review].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@example.com");
    const summary = summarizeThread(records, series, "p@example.com", patchStatusesOf(records, series).patches);
    const entry = summary.timeline.find((t) => t.message_id === "sashiko@example.com")!;
    expect(entry.kind).toBe("review");
    // Its findings are still listed as questions to answer; only the kind changed.
    expect(summary.open_questions.map((q) => q.message_id)).toContain("sashiko@example.com");
  });
});

describe("a mail reposted by B4 Relay", () => {
  // Real shape: From is the relay, the author is in X-Original-From (b4 reads the same header).
  const relayed = (id: string, subject: string, body: string, inReplyTo: string | null = null): string =>
    `From: Real Author via B4 Relay <devnull+real.author.example.com@kernel.org>\n` +
    `X-Original-From: Real Author <real@example.com>\n` +
    `Message-ID: <${id}>\nSubject: ${subject}\n` +
    `Date: Mon, 1 Dec 2026 00:00:00 +0000\n` +
    (inReplyTo ? `In-Reply-To: <${inReplyTo}>\n` : "") + `\n${body}\n`;

  it("keeps the archived From and the original author apart", async () => {
    stubThread([relayed("cover@example.com", "[PATCH 0/1] foo: fix", "cover")]);
    const page = await loadThreadPage("cover@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 10
    });
    const only = page.messages[0]!;
    expect(only.from).toEqual({ name: "Real Author via B4 Relay", address: "devnull+real.author.example.com@kernel.org" });
    expect(only.original_from).toEqual({ name: "Real Author", address: "real@example.com" });
  });

  it("reports the author, not the relay, in the summary and the series", async () => {
    stubThread([
      relayed("cover@example.com", "[PATCH 0/1] foo: fix", "cover"),
      relayed("p1@example.com", "[PATCH 1/1] foo: fix the thing", "patch", "cover@example.com")
    ]);
    const { records } = await loadThreadRecords("cover@example.com");
    expect(records[0]).toMatchObject({
      from_email: "devnull+real.author.example.com@kernel.org",
      author_email: "real@example.com",
      author_name: "Real Author"
    });

    const series = buildSeries(records, "p1@example.com");
    expect(series.cover_letter!.from).toEqual({ name: "Real Author", email: "real@example.com" });
    expect(series.patches[0]!.from).toEqual({ name: "Real Author", email: "real@example.com" });

    const summary = summarizeThread(records, series, "cover@example.com", patchStatusesOf(records, series).patches);
    expect(summary.participants).toEqual([{ email: "real@example.com", name: "Real Author", messages: 2 }]);
    expect(summary.first_post!.from).toBe("real@example.com");
  });

  it("falls back to From when there is no X-Original-From", async () => {
    stubThread([message("plain@example.com", "[PATCH] foo", "body")]);
    const { records } = await loadThreadRecords("plain@example.com");
    expect(records[0]).toMatchObject({
      from_email: "venkat@example.com",
      author_email: "venkat@example.com",
      author_name: "Venkat"
    });
  });
});

describe("parsing the relay header", () => {
  const withOriginal = (value: string): string =>
    `From: Relay <devnull+x@kernel.org>\nX-Original-From: ${value}\n` +
    `Message-ID: <m@example.com>\nSubject: [PATCH] foo\nDate: Mon, 1 Dec 2026 00:00:00 +0000\n\nbody\n`;

  it("reads a quoted display name without mistaking it for the address", async () => {
    stubThread([withOriginal('"John \\"Johnny\\" Doe" <john@example.com>')]);
    const page = await loadThreadPage("m@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 10
    });
    expect(page.messages[0]!.original_from).toEqual({ name: 'John "Johnny" Doe', address: "john@example.com" });
  });

  it("decodes an encoded-word display name", async () => {
    stubThread([withOriginal("=?utf-8?B?VmVua2F0IFlhZGxhcGF0aQ==?= <venkat@example.com>")]);
    const page = await loadThreadPage("m@example.com", {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 10
    });
    expect(page.messages[0]!.original_from).toEqual({ name: "Venkat Yadlapati", address: "venkat@example.com" });
  });

  it("gives up instead of putting the whole header in the address", async () => {
    for (const value of ["not an address at all", "<broken", "Group: a@example.com;"]) {
      stubThread([withOriginal(value)]);
      const { records } = await loadThreadRecords("m@example.com");
      expect(records[0]!.author_email, value).toBe("devnull+x@kernel.org"); // falls back to From
    }
  });
});

describe("who closed a question", () => {
  const patch = parsed("p@example.com", ["Dev", "dev@example.com"], "[PATCH 1/1] foo: fix", "patch body");
  const question = {
    ...parsed("q@example.com", ["Relay", "devnull+q@kernel.org"], "Re: [PATCH 1/1] foo: fix", "Is this safe?", "p@example.com"),
    original_from: { name: "Dev", address: "dev@example.com" }
  };
  const relayedFrom = (id: string, from: string, original: string | undefined) => ({
    ...parsed(id, [from, `${from.replace(/\W/g, "")}@kernel.org`], "Re: [PATCH 1/1] foo: fix", "Yes, it is fine.", "q@example.com"),
    ...(original ? { original_from: { name: "Dev", address: original } } : {})
  });

  const summaryOf = (reply: ReturnType<typeof relayedFrom>) => {
    const records = [patch, question, reply].map((m, i) => recordOf(i, m));
    const series = buildSeries(records, "p@example.com");
    return summarizeThread(records, series, "p@example.com", patchStatusesOf(records, series).patches);
  };

  it("does not close a question when the same author replies through another relay", () => {
    // Different From (another relay address), same X-Original-From: still the asker's own follow-up.
    const summary = summaryOf(relayedFrom("r1@example.com", "Other Relay", "dev@example.com"));
    expect(summary.answered_questions).toEqual([]);
    expect(summary.open_questions.map((q) => q.message_id)).toContain("q@example.com");
  });

  it("closes it when a different author answers", () => {
    const summary = summaryOf(relayedFrom("r2@example.com", "Maint", "maint@example.com"));
    expect(summary.answered_questions).toHaveLength(1);
    expect(summary.answered_questions[0]).toMatchObject({
      message_id: "q@example.com",
      answered_by_message_id: "r2@example.com",
      answered_by: "maint@example.com"
    });
    expect(summary.open_questions).toEqual([]);
  });
});
