import { describe, expect, it } from "vitest";
import { assertUsableResponse, formatUpstreamReport, hintForStatus, readPreview } from "../src/lore/http";

async function failureText(response: Response, requestUrl = "https://lore.kernel.org/all/x/raw"): Promise<string> {
  try {
    await assertUsableResponse(response, "lore message", requestUrl, 12);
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
  });
});
