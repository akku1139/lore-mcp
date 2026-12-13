import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { fetchRawMessage, loadThreadPage, searchLore } from "../src/lore/client.ts";
import { REQUEST_TIMEOUT_MS } from "../src/lore/limits.ts";
import { LoreError } from "../src/lore/types.ts";

const encoder = new TextEncoder();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * A response whose headers arrived but whose body never finishes. When the request budget runs out,
 * the body is errored the way a real aborted fetch errors it — a reader that is already waiting on
 * it rejects (cancelling a locked stream would do nothing).
 */
function hangingBody(firstChunk: Uint8Array, type = "text/plain"): void {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk);
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("The operation was aborted.", "AbortError"));
        });
      }
    });
    return new Response(stream, { status: 200, headers: { "content-type": type } });
  }));
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(() => null, (error: unknown) => error);
}

describe("a body that stalls after the headers", () => {
  it("is a timeout, not an internal error, once the request budget runs out", async () => {
    // The body stops after these bytes and never closes: the read hangs until the abort fires.
    hangingBody(encoder.encode("Message-ID: <slow@example.com>\n\n"));

    vi.useFakeTimers();
    const pending = fetchRawMessage("slow@example.com");
    const settled = failureOf(() => pending);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    const error = await settled;

    expect(error).toBeInstanceOf(LoreError);
    const lore = error as LoreError;
    expect(lore.kind).toBe("timeout");
    expect(lore.retryable).toBe(true);
    expect(lore.message).toMatch(/timed out while the response body was being read/);
    expect(lore.message).toMatch(/may succeed on a retry/);
  });

  it("classifies a broken body as a retryable network error, not a timeout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("Message-ID: <cut@example.com>\n\n"));
          controller.error(new TypeError("terminated"));
        }
      }),
      { status: 200, headers: { "content-type": "text/plain" } }
    )));

    const error = await failureOf(() => fetchRawMessage("cut@example.com"));
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).kind).toBe("network");
    expect((error as LoreError).retryable).toBe(true);
    expect((error as LoreError).message).toMatch(/failed while the response body was being read/);
  });

  it("keeps a real 404 a not_found, not a read failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not here", {
      status: 404, headers: { "content-type": "text/plain" }
    })));
    const error = await failureOf(() => fetchRawMessage("missing@example.com"));
    expect((error as LoreError).kind).toBe("not_found");
    expect((error as LoreError).retryable).toBe(false);
  });
});

describe("a thread mbox that stalls while it is being read later", () => {
  it("is reported as a timeout instead of escaping from the tool as internal", async () => {
    const mbox = gzipSync(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\nMessage-ID: <t@example.com>\nSubject: t\n\nbody\n"
    ));
    hangingBody(new Uint8Array(mbox.subarray(0, Math.floor(mbox.length / 2))), "application/gzip");

    vi.useFakeTimers();
    const pending = loadThreadPage("t@example.com", {
      bodyMode: "preview", includeQuoted: false, includeDiff: false, offset: 0, limit: 10
    });
    const settled = failureOf(() => pending);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    const error = await settled;

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).kind).toBe("timeout");
    expect((error as LoreError).retryable).toBe(true);
    expect((error as LoreError).message).toMatch(/timed out while the response body was being read/);
  });
});

describe("a search whose Atom body stalls", () => {
  it("is a timeout too, not an internal error", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("<?xml version=\"1.0\"?><feed><entry>"));
          signal?.addEventListener("abort", () => {
            controller.error(new DOMException("The operation was aborted.", "AbortError"));
          });
        }
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/atom+xml" } });
    }));

    vi.useFakeTimers();
    const pending = searchLore({ list: "all", query: "dma-buf", limit: 3, offset: 0 });
    const settled = failureOf(() => pending);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    const error = await settled;

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).kind).toBe("timeout");
    expect((error as LoreError).retryable).toBe(true);
    expect((error as LoreError).message).toMatch(/lore search.*timed out while the response body was being read/);
  });
});

describe("a gzip body that arrived complete but does not decode", () => {
  const request = { bodyMode: "preview" as const, includeQuoted: false, includeDiff: false, offset: 0, limit: 10 };

  it("is parse_failed and not retryable, unlike a broken transfer", async () => {
    const notGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(notGzip.slice().buffer as ArrayBuffer, {
      status: 200,
      headers: { "content-type": "application/gzip", "content-length": String(notGzip.byteLength) }
    })));

    const error = await failureOf(() => loadThreadPage("t@example.com", request));
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).kind).toBe("parse_failed");
    expect((error as LoreError).retryable).toBe(false);
    expect((error as LoreError).message).toMatch(/gzip stream that could not be decoded/);
  });

  it("stays a retryable network error when the transfer stopped short", async () => {
    const mbox = gzipSync(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\nMessage-ID: <t@example.com>\nSubject: t\n\nbody\n"
    ));
    const half = mbox.subarray(0, Math.floor(mbox.length / 2));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(half).buffer as ArrayBuffer, {
      status: 200,
      // the upstream promised the whole thing, and delivered half of it
      headers: { "content-type": "application/gzip", "content-length": String(mbox.length) }
    })));

    const error = await failureOf(() => loadThreadPage("t@example.com", request));
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).kind).toBe("network");
    expect((error as LoreError).retryable).toBe(true);
  });
});
