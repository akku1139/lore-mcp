import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { searchLore } from "../src/lore/client.ts";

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

describe("search: HTML answers and bodies that break", () => {
  const args = { list: "all", query: "x", limit: 3, offset: 0 } as const;

  const brokenBody = (first: string): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
    },
    pull(controller) {
      controller.error(new TypeError("terminated"));
    }
  });

  it("reports a 404 bot page as not_found and says the body read failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(brokenBody("Not Found"), {
      status: 404, headers: { "content-type": "text/html" }
    })));
    const error = await searchLore(args).then(() => new Error("expected failure"), (e: unknown) => e as Error);
    expect((error as { kind?: string }).kind).toBe("not_found");
    expect(error.message).toContain("Not Found");
    expect(error.message).toContain("Reading the body failed after 9 bytes: network");
  });

  it("does not call a 2xx HTML page a challenge when its body never arrived", async () => {
    // "upstream_blocked" means "the body is a bot challenge, do not retry", and that is a claim about
    // the body. A body that broke says nothing about a challenge: the failure is the read, and a
    // transport failure is worth retrying.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(brokenBody("<html><title>Anubis"), {
      status: 200, headers: { "content-type": "text/html; charset=UTF-8" }
    })));
    const error = await searchLore(args).then(() => new Error("expected failure"), (e: unknown) => e as Error);
    expect((error as { kind?: string; retryable?: boolean }).kind).toBe("network");
    expect((error as { retryable?: boolean }).retryable).toBe(true);
    expect(error.message).toContain("Anubis");
    expect(error.message).toContain("Reading the body failed after 19 bytes: network");
  });

  it("does not mistake a body it could not read for an empty result", async () => {
    // The "No results found" page is recognized by its body; a body that broke must not be mistaken
    // for it, or a timeout would be reported as "the query has no results".
    vi.stubGlobal("fetch", vi.fn(async () => new Response(brokenBody("No results"), {
      status: 404, headers: { "content-type": "text/html" }
    })));
    const error = await searchLore(args).then(() => new Error("expected failure"), (e: unknown) => e as Error);
    expect((error as { kind?: string }).kind).toBe("not_found");
  });

  it("still treats the intact empty-result page as an empty result", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><pre>[No results found]</pre></html>", {
      status: 404, headers: { "content-type": "text/html; charset=UTF-8" }
    })));
    const result = await searchLore(args);
    expect(result).toMatchObject({ count: 0, has_more: false, next_offset: null, duplicates_removed: 0 });
  });
});
