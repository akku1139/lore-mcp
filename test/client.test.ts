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
    expect(error.message).toContain("Request URL: https://lore.kernel.org/all/?x=A&q=dma-buf&l=5");
    expect(error.message).toContain("server: cloudflare");
    expect(error.message).toContain("error code: 521");
    expect(error.message).toContain("cf-ray: 9f00-NRT");
  });
});

describe("searchLore empty results", () => {
  const args = { list: "linux-mediatek", query: "nosuchthing", limit: 3, offset: 0 } as const;

  it("treats the 404 'No results found' HTML page as an empty result", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<html><title>x - search results</title><pre>[No results found]</pre></html>", {
        status: 404, headers: { "content-type": "text/html; charset=UTF-8" }
      })
    ));
    const result = await searchLore(args);
    expect(result.count).toBe(0);
    expect(result.items).toEqual([]);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeNull();
  });

  it("treats an offset past the end (a feed with no entries) as an empty result", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("</feed>", { status: 200, headers: { "content-type": "application/atom+xml" } })
    ));
    const result = await searchLore({ ...args, offset: 100_000 });
    expect(result.count).toBe(0);
    expect(result.has_more).toBe(false);
  });

  it("still reports a real 404 page as not_found", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } })
    ));
    const error = await searchLore(args).then(() => new Error("expected failure"), (e: unknown) => e as Error);
    expect((error as { kind?: string }).kind).toBe("not_found");
  });
});

describe("upstream Accept negotiation", () => {
  it("sends the Accept header each caller asks for", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>)?.Accept));
      return new Response("</feed>", { status: 200, headers: { "content-type": "application/atom+xml" } });
    }));
    await searchLore({ list: "all", query: "x", limit: 1, offset: 0 });
    expect(seen[0]).toMatch(/application\/atom\+xml/);
  });
});
