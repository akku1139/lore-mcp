import { describe, expect, it } from "./harness.ts";
import { buildThreadPage, decodeCursor, stripDiff, stripQuoted } from "../src/lore/thread.ts";
import { threadFixture } from "./fixtures.ts";

const base = { bodyMode: "preview" as const, includeQuoted: false, includeDiff: false, offset: 0, limit: 10 };

describe("thread paging on the real 52-message CCF thread", () => {
  it("returns every message exactly once, in archive order, across pages", async () => {
    const messages = await threadFixture("ccf-35-patch.mbox.gz");
    const root = messages[0]!.message_id!;
    expect(messages.length).toBe(52);

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = buildThreadPage(root, messages, { ...base, limit: 10, cursor });
      seen.push(...page.messages.map((m) => m.message_id!));
      expect(page.total_count).toBe(52);
      expect(page.returned_count).toBe(page.messages.length);
      cursor = page.next_cursor ?? undefined;
      pages += 1;
      expect(page.has_more).toBe(cursor !== undefined);
    } while (cursor);

    expect(pages).toBe(6);
    expect(seen).toEqual(messages.map((m) => m.message_id));
    expect(new Set(seen).size).toBe(52);
  });

  it("rejects a cursor that belongs to another thread or a changed thread", async () => {
    const messages = await threadFixture("ccf-35-patch.mbox.gz");
    const root = messages[0]!.message_id!;
    const first = buildThreadPage(root, messages, { ...base, limit: 10 });
    expect(() => buildThreadPage("other@example.test", messages, { ...base, cursor: first.next_cursor! }))
      .toThrow(/different thread/);
    expect(() => buildThreadPage(root, messages.slice(0, 40), { ...base, cursor: first.next_cursor! }))
      .toThrow(/thread changed/);
    expect(() => buildThreadPage(root, messages, { ...base, cursor: "not-a-cursor!!" }))
      .toThrow(/not valid/);
    expect(decodeCursor(first.next_cursor!).o).toBe(10);
  });

  it("reports an offset beyond the end as invalid input", async () => {
    const messages = await threadFixture("rnull-spdx.mbox.gz");
    expect(() => buildThreadPage(messages[0]!.message_id!, messages, { ...base, offset: 99 })).toThrow(/beyond/);
  });
});

describe("thread body controls", () => {
  it("headers mode omits bodies and says why", async () => {
    const messages = await threadFixture("rnull-spdx.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, { ...base, bodyMode: "headers" });
    expect(page.messages.every((m) => m.body === null && m.body_omitted_reason === "headers_only")).toBe(true);
    expect(page.messages.every((m) => m.original_body_available)).toBe(true);
  });

  it("preview mode caps each body and marks truncation", async () => {
    const messages = await threadFixture("powervr-sgx-v1.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, { ...base, limit: 50, maxBodyChars: 300 });
    for (const m of page.messages) {
      if (m.body !== null) expect(m.body.length).toBeLessThanOrEqual(300);
    }
    expect(page.body_truncated).toBe(true);
    expect(page.page_truncated).toBe(false); // the whole 33-message thread is on this page
    expect(page.truncated).toBe(true); // deprecated alias
  });

  it("omits diffs by default and states how many lines were removed", async () => {
    const messages = await threadFixture("powervr-sgx-v1.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, { ...base, bodyMode: "full", limit: 50 });
    const withDiffMarker = page.messages.filter((m) => m.body?.includes("[diff omitted:"));
    expect(withDiffMarker.length).toBeGreaterThan(0);
    expect(withDiffMarker.some((m) => m.diff_lines_omitted > 0)).toBe(true);

    const full = buildThreadPage(messages[0]!.message_id!, messages, {
      ...base, bodyMode: "full", limit: 50, includeDiff: true, maxBodyChars: 100_000
    });
    expect(full.messages.some((m) => m.body?.includes("diff --git "))).toBe(true);
  });

  it("total body budget is shared across the page", async () => {
    const messages = await threadFixture("powervr-sgx-v1.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, {
      ...base, bodyMode: "full", limit: 20, maxTotalChars: 5_000, maxBodyChars: 20_000, includeDiff: true
    });
    const total = page.messages.reduce((sum, m) => sum + (m.body?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(5_000);
    expect(page.messages.some((m) => m.body_omitted_reason === "total_budget_exhausted")).toBe(true);
  });

  it("strips quoted lines only when include_quoted is false", () => {
    expect(stripQuoted("hi\n> old\n> older\nnew").text).toBe("hi\nnew");
    expect(stripQuoted("hi\n> old").removed).toBe(1);
    expect(stripDiff("msg\ndiff --git a/x b/x\n+x").text).toContain("[diff omitted: 2 lines");
  });
});

describe("MIME decoding on real threads", () => {
  it("decodes a bare Base64 body that has no Content-Transfer-Encoding header", async () => {
    const messages = await threadFixture("rtw88-smartchip.mbox.gz");
    const heuristic = messages.filter((m) => m.body_decoding === "base64-heuristic");
    expect(heuristic.length).toBeGreaterThan(0);
    expect(heuristic[0]!.body).toContain("Hi Luka");
    expect(heuristic[0]!.body_note).toMatch(/heuristically/);
    expect(messages.some((m) => m.body_undecodable)).toBe(false);
  });

  it("decodes declared Base64 parts through the normal parser", async () => {
    const messages = await threadFixture("rtw88-smartchip.mbox.gz");
    const declared = messages.filter((m) => m.transfer_encoding?.toLowerCase() === "base64");
    expect(declared.length).toBe(2);
    for (const m of declared) {
      expect(m.body_decoding).toBe("as-is");
      expect(m.body).not.toMatch(/^[A-Za-z0-9+/=\n]{64,}$/);
      expect(m.body).toContain("wrote:");
    }
  });

  it("returns header metadata including encoding and sender", async () => {
    const messages = await threadFixture("rtw88-smartchip.mbox.gz");
    const first = messages[0]!;
    expect(first.content_type).toMatch(/text\/plain/);
    expect(first.charset).not.toBeNull();
    expect(first.in_reply_to === null || typeof first.in_reply_to === "string").toBe(true);
  });
});

describe("page_truncated is not body_truncated", () => {
  it("a whole small thread in headers mode is complete: nothing missing, nothing cut", async () => {
    const messages = await threadFixture("rnull-spdx.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, { ...base, bodyMode: "headers", limit: 50 });
    expect(page.returned_count).toBe(page.total_count);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
    expect(page.page_truncated).toBe(false);
    expect(page.body_truncated).toBe(false);
    expect(page.body_truncated_count).toBe(0);
    expect(page.truncated).toBe(false);
  });

  it("every message returned but bodies clipped says body_truncated, not page_truncated", async () => {
    // The bug report's case: all messages came back, yet `truncated` was true because the
    // 1,000-character preview had cut a body.
    const messages = await threadFixture("rnull-spdx.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, { ...base, bodyMode: "full", limit: 50, maxBodyChars: 40 });
    expect(page.returned_count).toBe(page.total_count);
    expect(page.page_truncated).toBe(false);
    expect(page.has_more).toBe(false);
    expect(page.body_truncated).toBe(true);
    expect(page.body_truncated_count).toBe(page.messages.filter((m) => m.body_truncated).length);
    expect(page.body_truncated_count).toBeGreaterThan(0);
    expect(page.truncated).toBe(true); // the alias still means "something is missing somewhere"
  });

  it("a window that starts late is page_truncated even when every body is complete", async () => {
    const messages = await threadFixture("ccf-35-patch.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, {
      ...base, bodyMode: "headers", offset: 10, limit: 10
    });
    expect(page.returned_count).toBe(10);
    expect(page.has_more).toBe(true);
    expect(page.page_truncated).toBe(true);
    expect(page.body_truncated).toBe(false);
  });

  it("the last page of a long thread is page_truncated only because it starts late", async () => {
    const messages = await threadFixture("ccf-35-patch.mbox.gz");
    const page = buildThreadPage(messages[0]!.message_id!, messages, {
      ...base, bodyMode: "headers", offset: 50, limit: 10
    });
    expect(page.has_more).toBe(false);
    expect(page.returned_count).toBe(2);
    expect(page.page_truncated).toBe(true);
  });
});
