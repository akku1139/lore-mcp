import { describe, expect, it } from "vitest";
import { assertNotHtml, upstreamStatusError } from "../src/lore/http";

describe("upstream error classification", () => {
  it("labels Cloudflare 52x as an upstream/network problem", () => {
    const error = upstreamStatusError("lore search", 521);
    expect(error.message).toContain("HTTP 521");
    expect(error.message).toContain("not a malformed response");
  });

  it("keeps 404 and 429 messages", () => {
    expect(upstreamStatusError("lore message", 404).message).toContain("not found (HTTP 404)");
    expect(upstreamStatusError("lore message", 429).message).toContain("rate limit (HTTP 429)");
  });
});

describe("HTML challenge detection", () => {
  it("rejects text/html responses", () => {
    const response = new Response("<html></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
    expect(() => assertNotHtml(response, "lore search")).toThrow(/bot-protection challenge/);
  });

  it("accepts Atom and plain text responses", () => {
    const atom = new Response("<feed/>", { headers: { "content-type": "application/atom+xml" } });
    const text = new Response("From: a", { headers: { "content-type": "text/plain" } });
    expect(() => assertNotHtml(atom, "lore search")).not.toThrow();
    expect(() => assertNotHtml(text, "lore message")).not.toThrow();
  });
});
