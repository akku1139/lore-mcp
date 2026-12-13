import { describe, expect, it } from "./harness.ts";
import { gunzipSync } from "node:zlib";
import { MboxScanner, iterateMboxStream } from "../src/lore/mbox-stream.ts";
import { splitMboxrd } from "../src/lore/mbox.ts";
import { assembleThreadPage, buildThreadPage, threadWindow, type ThreadRequest } from "../src/lore/thread.ts";
import { parseThreadMessage } from "../src/lore/email.ts";
import { fixture, threadFixture } from "./fixtures.ts";

const FIXTURES = ["ccf-35-patch.mbox.gz", "powervr-sgx-v1.mbox.gz", "rnull-spdx.mbox.gz", "rtw88-smartchip.mbox.gz"];

function scanInChunks(raw: Uint8Array, size: number): Uint8Array[] {
  const scanner = new MboxScanner();
  for (let i = 0; i < raw.byteLength; i += size) scanner.feed(raw.subarray(i, i + size));
  scanner.end();
  return scanner.ready.map((m) => m.bytes);
}

describe("streaming mbox splitter", () => {
  for (const name of FIXTURES) {
    it(`matches splitMboxrd for ${name} at every chunk size`, () => {
      const raw = new Uint8Array(gunzipSync(fixture(name)));
      const expected = splitMboxrd(raw).map((b) => Buffer.from(b).toString("base64"));
      for (const size of [1, 7, 512, 65_536, raw.byteLength]) {
        const got = scanInChunks(raw, size).map((b) => Buffer.from(b).toString("base64"));
        expect(got, `chunk ${size}`).toEqual(expected);
      }
    });
  }

  it("rejects input without any separator", () => {
    const scanner = new MboxScanner();
    scanner.feed(new TextEncoder().encode("just text\nno separator\n"));
    expect(() => scanner.end()).toThrow(/no message separators/);
  });

  it("paginates a streamed thread exactly like the fully loaded one", async () => {
    const raw = new Uint8Array(gunzipSync(fixture("ccf-35-patch.mbox.gz")));
    const all = await threadFixture("ccf-35-patch.mbox.gz");
    const root = all[0]!.message_id!;
    const base: ThreadRequest = { bodyMode: "preview", includeQuoted: false, includeDiff: false, offset: 0, limit: 10 };

    let cursor: string | undefined;
    const streamed: string[] = [];
    for (let page = 0; page < 10; page += 1) {
      const request = { ...base, cursor };
      const window = threadWindow(root, request);
      const chunks = [raw.subarray(0, 300), raw.subarray(300)];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Re-compress is unnecessary: iterateMboxStream takes decompressed bytes.
          for (const c of chunks) controller.enqueue(c);
          controller.close();
        }
      });
      const kept: Uint8Array[] = [];
      let total = 0;
      for await (const message of iterateMboxStream(stream, 64 * 1024 * 1024)) {
        total = message.index + 1;
        if (message.index >= window.offset && message.index < window.offset + window.limit) kept.push(message.bytes);
      }
      const parsed = [];
      for (const bytes of kept) parsed.push(await parseThreadMessage(bytes));
      const page_ = assembleThreadPage(root, total, window, parsed, request);
      streamed.push(...page_.messages.map((m) => m.message_id!));
      cursor = page_.next_cursor ?? undefined;
      if (!cursor) break;
    }
    expect(streamed).toEqual(all.map((m) => m.message_id));
    expect(buildThreadPage(root, all, base).total_count).toBe(52);
  });
});

describe("streaming guard", () => {
  it("stops with response_too_large when the decompressed mbox exceeds the guard", async () => {
    const raw = new Uint8Array(gunzipSync(fixture("ccf-35-patch.mbox.gz")));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(raw); controller.close(); }
    });
    const consume = async () => { for await (const _ of iterateMboxStream(stream, 10_000)) void _; };
    await expect(consume()).rejects.toMatchObject({ kind: "response_too_large" });
  });
});

describe("one message with a very long unwrapped line", () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const line = "A".repeat(512 * 1024);
  const chunk = `Message-ID: <long@example.com>\n\n${line}\n`;
  const raw = encoder.encode(`From mboxrd@z Thu Jan  1 00:00:00 1970\n${chunk}`);

  it("is reassembled correctly at every chunk size", () => {
    for (const size of [1_024, 64 * 1024, raw.byteLength]) {
      const got = scanInChunks(raw, size);
      expect(got, `chunk ${size}`).toHaveLength(1);
      expect(decoder.decode(got[0]!)).toBe(chunk);
    }
  });

  it("stops mid-line as soon as the message passes its own byte limit", () => {
    // The line never ends, so a limit that waits for the next separator or for the end of the
    // stream would let the whole message pile up first.
    const scanner = new MboxScanner({ maxMessageBytes: 4_096 });
    scanner.feed(encoder.encode("From mboxrd@z Thu Jan  1 00:00:00 1970\nMessage-ID: <big@example.com>\n\n"));
    expect(() => scanner.feed(encoder.encode("x".repeat(5_000)))).toThrow(/one message exceeds 4096 bytes/);
  });

  it("reports that failure as response_too_large through the iterator", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("From mboxrd@z Thu Jan  1 00:00:00 1970\nMessage-ID: <big@example.com>\n\n"));
        controller.enqueue(encoder.encode("x".repeat(5_000)));
        controller.close();
      }
    });
    const consume = async () => {
      for await (const _ of iterateMboxStream(stream, 64 * 1024 * 1024, { maxMessageBytes: 4_096 })) void _;
    };
    await expect(consume()).rejects.toMatchObject({ kind: "response_too_large" });
  });
});
