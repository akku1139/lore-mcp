import { describe, expect, it } from "./harness.ts";
import { assertUsableResponse, contentLengthOf, formatUpstreamReport, hintForStatus, readPreview } from "../src/lore/http.ts";

async function failureText(response: Response, requestUrl = "https://lore.kernel.org/all/x/raw"): Promise<string> {
  try {
    await assertUsableResponse(response, "lore message", requestUrl, { elapsedMs: 12 });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a failure");
}

describe("upstream failure report", () => {
  it("includes status, headers, body and hint for a 521", async () => {
    const response = new Response("<html>Web server is down</html>", {
      status: 521,
      headers: { "content-type": "text/html; charset=UTF-8", "cf-ray": "abc123-NRT", "set-cookie": "secret=1" }
    });
    const text = await failureText(response);
    expect(text).toContain("HTTP 521");
    expect(text).toContain("Request URL: https://lore.kernel.org/all/x/raw");
    expect(text).toContain("Elapsed: 12 ms");
    expect(text).toContain("cf-ray: abc123-NRT");
    expect(text).toContain("set-cookie: <redacted");
    expect(text).not.toContain("secret=1");
    expect(text).toContain("Web server is down");
    expect(text).toContain("cf-ray: abc123-NRT");
    expect(text).toContain("Hint: Cloudflare's edge could not get a valid response");
  });

  it("truncates a large error body to the preview size", async () => {
    const big = "x".repeat(20_000);
    const response = new Response(big, { status: 500, headers: { "content-type": "text/plain" } });
    const text = await failureText(response);
    expect(text).toContain("truncated to 4096 bytes");
    expect(text.length).toBeLessThan(6_000);
  });

  it("reports a 2xx HTML page as a challenge with body preview", async () => {
    const response = new Response("<!doctype html><title>Making sure you're not a bot!</title>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" }
    });
    const text = await failureText(response);
    expect(text).toContain("returned an HTML page instead of data");
    expect(text).toContain("Making sure you're not a bot!");
    expect(text).toContain("Anubis");
  });

  it("passes a normal Atom response through", async () => {
    const response = new Response("<feed/>", { status: 200, headers: { "content-type": "application/atom+xml" } });
    await expect(assertUsableResponse(response, "lore search", "https://lore.kernel.org/all/?q=x")).resolves.toBeUndefined();
  });

  it("gives a retry hint for 429 using Retry-After", () => {
    expect(hintForStatus(429, new Headers({ "retry-after": "30" }), false)).toContain("30 seconds");
  });

  it("notes redirects in the final URL", () => {
    const text = formatUpstreamReport({
      label: "lore message failed with HTTP 404",
      requestUrl: "https://lore.kernel.org/a",
      finalUrl: "https://lore.kernel.org/b",
      status: 404
    });
    expect(text).toContain("Final URL (after redirects): https://lore.kernel.org/b");
  });
});

describe("readPreview", () => {
  it("returns at most the requested bytes", async () => {
    const preview = await readPreview(new Response("abcdefghij"), 4);
    expect(new TextDecoder().decode(preview.bytes)).toBe("abcd");
    expect(preview.truncated).toBe(true);
    expect(preview.error).toBeUndefined();
  });

  it("reports a body that breaks instead of silently returning less", async () => {
    const preview = await readPreview(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
      // Fails only once the queued chunk has been read, the way a reset mid-body behaves.
      pull(controller) {
        controller.error(new TypeError("terminated"));
      }
    })), 1024, { label: "lore search", requestUrl: "https://lore.kernel.org/all/" });
    expect(new TextDecoder().decode(preview.bytes)).toBe("partial");
    expect(preview.error?.kind).toBe("network");
    expect(preview.error?.retryable).toBe(true);
  });

  it("does not call a body that ends exactly on the budget truncated", async () => {
    // Reading the budget first and checking it before the next read reported a body of exactly
    // maxBytes as cut, so a 4 KiB error page said "truncated" although every byte was there.
    const exact = await readPreview(new Response("abcd"), 4);
    expect(new TextDecoder().decode(exact.bytes)).toBe("abcd");
    expect(exact.truncated).toBe(false);

    const oneMore = await readPreview(new Response("abcde"), 4);
    expect(oneMore.truncated).toBe(true);
  });

  it("names the budget that was actually used, not this module's own", async () => {
    // The search page reads its preview with a larger budget and hands it to assertUsableResponse;
    // the report used to say "truncated to 4096 bytes" over a body of 16384.
    const response = new Response("x".repeat(50_000), { status: 429, headers: { "content-type": "text/plain" } });
    const preview = await readPreview(response, 16_384);
    const text = formatUpstreamReport({ label: "lore search failed with HTTP 429", requestUrl: "https://lore.kernel.org/all/", status: 429, body: preview });
    expect(text).toContain("(16384 bytes read, truncated to 16384 bytes)");
    expect(text).not.toContain("4096");
  });

  it("reports a body read that our own timeout aborted", async () => {
    const aborted = AbortSignal.abort();
    const preview = await readPreview(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new DOMException("The operation was aborted.", "AbortError"));
      }
    })), 1024, { label: "lore search", requestUrl: "https://lore.kernel.org/all/", signal: aborted });
    expect(preview.error?.kind).toBe("timeout");
  });
});

describe("content-length", () => {
  it("is unknown when the upstream did not declare one", () => {
    // Number(null) is 0, so "no header" used to look like "an empty body": the short-body check
    // could never fire and a Content-Length pre-check passed for a body of any size.
    expect(contentLengthOf(new Headers())).toBeNull();
    expect(contentLengthOf(new Headers({ "content-length": "0" }))).toBe(0);
    expect(contentLengthOf(new Headers({ "content-length": "1234" }))).toBe(1234);
    expect(contentLengthOf(new Headers({ "content-length": "not a number" }))).toBeNull();
  });

  it("still refuses a body whose declared length is over the limit", async () => {
    const response = new Response("small", { headers: { "content-length": "999999" } });
    await expect(
      assertUsableResponse(response, "lore message", "https://lore.kernel.org/all/x/raw")
    ).resolves.toBeUndefined();
  });
});

describe("an error report whose body broke while being read", () => {
  it("still reports the status, and says the body read failed", async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("No results"));
      },
      pull(controller) {
        controller.error(new TypeError("terminated"));
      }
    }), { status: 502, headers: { "content-type": "text/plain" } });
    const text = await failureText(response);
    expect(text).toContain("HTTP 502");
    expect(text).toContain("No results");
    expect(text).toContain("Reading the body failed after 10 bytes: network");
  });
});
