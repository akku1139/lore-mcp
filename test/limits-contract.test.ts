import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { loadThreadPage } from "../src/lore/client.ts";
import { parseBodyChars, type ThreadRequest } from "../src/lore/thread.ts";

const encoder = new TextEncoder();
afterEach(() => vi.unstubAllGlobals());

const SEPARATOR = "From mboxrd@z Thu Jan  1 00:00:00 1970\n";

/** Serve the given messages as the thread mbox that loadThreadPage() streams. */
function stubThread(...messages: string[]): void {
  const gz = new Uint8Array(gzipSync(encoder.encode(messages.join(""))));
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(gz.slice().buffer as ArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } })
  ));
}

/** Prose of an exact length. (Repeating one letter would trip the bare-Base64 heuristic.) */
const prose = (chars: number): string =>
  "lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(Math.ceil(chars / 57)).slice(0, chars);

const message = (id: string, body: string): string =>
  `${SEPARATOR}Message-ID: <${id}>\nSubject: ${id}\nFrom: Dev <dev@example.com>\n` +
  `Date: Mon, 1 Dec 2026 00:00:00 +0000\n\n${body}\n`;

const base: ThreadRequest = { bodyMode: "full", includeQuoted: false, includeDiff: false, offset: 0, limit: 10 };

describe("max_body_chars is honored, not silently capped", () => {
  it("returns a 60,000-character body whole when 100,000 was asked for", async () => {
    // The parser used to stop at 40,000 whatever the caller said, so this came back truncated.
    const body = prose(60_000);
    stubThread(message("big@example.com", body));
    const page = await loadThreadPage("big@example.com", { ...base, maxBodyChars: 100_000, maxTotalChars: 500_000 });
    const only = page.messages[0]!;
    // One trailing newline comes from the mbox writer, not from the body.
    expect(only.body!.replace(/\n$/, "")).toBe(body);
    expect(only.body_chars).toBeGreaterThanOrEqual(body.length);
    expect(only.body_truncated).toBe(false);
    expect(page.body_truncated).toBe(false);
    expect(page.body_truncated_count).toBe(0);
  });

  it("stops at the tool's own maximum and reports it", async () => {
    stubThread(message("huge@example.com", prose(120_000)));
    const page = await loadThreadPage("huge@example.com", { ...base, maxBodyChars: 100_000, maxTotalChars: 500_000 });
    const only = page.messages[0]!;
    expect(only.body_chars).toBe(100_000);
    expect(only.body_truncated).toBe(true);
  });

  it("preview mode still clips at the default preview size", async () => {
    stubThread(message("long@example.com", prose(5_000)));
    const page = await loadThreadPage("long@example.com", { ...base, bodyMode: "preview" });
    const only = page.messages[0]!;
    expect(only.body_chars).toBe(1_000);
    expect(only.body_truncated).toBe(true);
  });

  it("names the amount the parser is asked for, never more than the tool can return", () => {
    expect(parseBodyChars({ ...base, maxBodyChars: 100_000 })).toBe(100_000);
    expect(parseBodyChars({ ...base, maxBodyChars: 500_000 })).toBe(100_000);
    expect(parseBodyChars({ ...base, maxBodyChars: undefined })).toBe(20_000);
    expect(parseBodyChars({ ...base, bodyMode: "preview", maxBodyChars: undefined })).toBe(1_000);
    expect(parseBodyChars({ ...base, maxBodyChars: 0 })).toBe(0);
  });
});

describe("a withheld body counts as a truncated body", () => {
  it("keeps body_truncated_count equal to the messages marked body_truncated", async () => {
    // "////" is Base64 that decodes to bytes which are not UTF-8: the body is withheld, not shown.
    stubThread(message("ok@example.com", "ordinary text"), message("bin@example.com", "////".repeat(20)));
    const page = await loadThreadPage("ok@example.com", { ...base, maxBodyChars: 100_000, maxTotalChars: 500_000 });
    const withheld = page.messages.find((m) => m.body_omitted_reason === "undecodable");
    expect(withheld).toBeDefined();
    expect(withheld!.body).toBeNull();
    expect(withheld!.body_truncated).toBe(true);
    expect(page.body_truncated_count).toBe(page.messages.filter((m) => m.body_truncated).length);
    expect(page.body_truncated_count).toBe(1);
  });

  it("does not count a body omitted by request (headers mode) as truncated", async () => {
    stubThread(message("a@example.com", prose(5_000)), message("b@example.com", prose(5_000)));
    const page = await loadThreadPage("a@example.com", { ...base, bodyMode: "headers" });
    expect(page.messages.every((m) => m.body_omitted_reason === "headers_only")).toBe(true);
    expect(page.body_truncated).toBe(false);
    expect(page.body_truncated_count).toBe(0);
  });
});

describe("headers mode reports no truncation", () => {
  it("says headers_only even for a body the parser had to withhold", async () => {
    stubThread(message("ok@example.com", prose(2_000)), message("bin@example.com", "////".repeat(20)));
    const page = await loadThreadPage("ok@example.com", { ...base, bodyMode: "headers" });
    expect(page.messages.every((m) => m.body_omitted_reason === "headers_only")).toBe(true);
    expect(page.body_truncated).toBe(false);
    expect(page.body_truncated_count).toBe(0);
  });
});
describe("a body the page budget cut", () => {
  it("says which limit cut it instead of leaving body_omitted_reason null", async () => {
    // Six bodies of 19,500 characters in full mode: the 60,000-character page budget cuts the third
    // and empties the rest. The description points at body_omitted_reason for exactly this case.
    stubThread(...[1, 2, 3, 4, 5, 6].map((n) => message(`m${n}@example.com`, prose(19_500))));
    const page = await loadThreadPage("m1@example.com", { ...base, maxBodyChars: 100_000 });
    const cut = page.messages.find((m) => m.body_truncated && m.body_chars > 0 && m.body_chars < 19_500);
    expect(cut, "the page must contain a cut body").toBeDefined();
    expect(cut!.body_truncated).toBe(true);
    expect(cut!.body_omitted_reason === null, "a cut body needs a reason").toBe(false);
  });

  it("names the per-message limit when that is what cut it", async () => {
    stubThread(message("a@example.com", prose(5_000)));
    const page = await loadThreadPage("a@example.com", { ...base, maxBodyChars: 1_000, maxTotalChars: 500_000 });
    expect(page.messages[0]!.body_omitted_reason).toBe("per_message_limit");
  });
});
