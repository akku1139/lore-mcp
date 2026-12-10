import { afterEach, describe, expect, it, vi } from "vitest";
import { searchLore } from "../src/lore/client";

afterEach(() => vi.unstubAllGlobals());

describe("searchLore error reporting", () => {
  it("surfaces status, body and hint when upstream returns 521", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("error code: 521", {
        status: 521,
        headers: { "content-type": "text/plain", "cf-ray": "9f00-NRT", server: "cloudflare" }
      })
    ));
    const error = await searchLore({ list: "all", query: "dma-buf", limit: 5, offset: 0 })
      .then(() => new Error("expected failure"), (e: unknown) => e as Error);
    expect(error.message).toMatch(/^lore\.kernel\.org: lore search failed with HTTP 521/);
    expect(error.message).toContain("Request URL: https://lore.kernel.org/all/?x=A&q=dma-buf&l=5&o=0");
    expect(error.message).toContain("server: cloudflare");
    expect(error.message).toContain("error code: 521");
    expect(error.message).toContain("cf-ray: 9f00-NRT");
  });
});
