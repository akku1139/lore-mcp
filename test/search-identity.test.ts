import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { searchLore } from "../src/lore/client.ts";
import { isRelayCopy, messageIdKey } from "../src/lore/identity.ts";
import type { LoreSearchItem } from "../src/lore/types.ts";

afterEach(() => vi.unstubAllGlobals());

const MID = "20261213-mt7620-ethernet-rfc-20261208-v5-0-a301d5ab45d2@gmail.com";

const entry = (over: Partial<LoreSearchItem>): LoreSearchItem => ({
  subject: "[PATCH RFC net-next v5 0/6] net: ethernet: mtk_eth_soc: add support for the MT7620A/N frame engine",
  author: "Gleb Pesin",
  email: "dormancygrace@gmail.com",
  updated: "2026-12-13T00:17:56Z",
  link: `https://lore.kernel.org/all/${MID}/`,
  id: `urn:uuid:${over.message_id ?? MID}`,
  message_id: MID,
  snippet: "cover letter",
  ...over
});

function atomFeed(items: LoreSearchItem[]): string {
  const entries = items.map((item) => `
    <entry>
      <title>${item.subject}</title>
      <id>${item.id}</id>
      <updated>${item.updated}</updated>
      <author><name>${item.author}</name><email>${item.email}</email></author>
      <link rel="alternate" href="https://lore.kernel.org/all/${encodeURIComponent(item.message_id)}/" />
      <content type="html">&lt;p&gt;${item.snippet}&lt;/p&gt;</content>
    </entry>`).join("");
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
}

/** Serves the feed the way lore does: `o` is the offset, `l` the page size. */
function stubFeed(items: LoreSearchItem[]): { calls: number[] } {
  const calls: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    const offset = Number(url.searchParams.get("o") ?? "0");
    const limit = Number(url.searchParams.get("l") ?? "10");
    calls.push(offset);
    const page = items.slice(offset, offset + limit);
    const xml = page.length === 0 ? "</feed>" : atomFeed(page);
    return new Response(xml, { status: 200, headers: { "content-type": "application/atom+xml" } });
  }));
  return { calls };
}

describe("one mail, two inboxes", () => {
  // The real shape: the same Message-ID twice, once posted through B4 Relay and once by the author.
  const relayCopy = entry({
    author: "Gleb Pesin via B4 Relay",
    email: "devnull+dormancygrace.gmail.com@kernel.org",
    updated: "2026-12-13T00:18:08Z"
  });
  const authorCopy = entry({ updated: "2026-12-13T00:17:56Z" });

  it("is one search result, and it is the author's copy", async () => {
    stubFeed([relayCopy, authorCopy]);
    const result = await searchLore({ list: "all", query: MID, limit: 10, offset: 0 });
    expect(result.count).toBe(1);
    expect(result.duplicates_removed).toBe(1);
    expect(result.items[0]).toMatchObject({ author: "Gleb Pesin", email: "dormancygrace@gmail.com" });
    expect(result.items[0]!.relay).toBeUndefined();
  });

  it("keeps the author's copy even when the relay's came second", async () => {
    stubFeed([authorCopy, relayCopy]);
    const result = await searchLore({ list: "all", query: MID, limit: 10, offset: 0 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.email).toBe("dormancygrace@gmail.com");
    expect(result.duplicates_removed).toBe(1);
  });

  it("does not hand a copy back on the next page when limit is 1", async () => {
    // The reported case: with limit=1 the first call returns the relay copy and the second the
    // author's copy of the same mail. The scan has to read past its quota to merge them.
    stubFeed([relayCopy, authorCopy, entry({ message_id: "next@example.com", subject: "another mail" })]);
    const first = await searchLore({ list: "all", query: MID, limit: 1, offset: 0 });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]!.email).toBe("dormancygrace@gmail.com");
    expect(first.duplicates_removed).toBe(1);
    expect(first.next_offset).toBe(2);

    const second = await searchLore({ list: "all", query: MID, limit: 1, offset: first.next_offset! });
    expect(second.items.map((item) => item.message_id)).toEqual(["next@example.com"]);
    expect(second.duplicates_removed).toBe(0);
  });

  it("marks the entry as a relay copy when it is the only copy there is", async () => {
    stubFeed([relayCopy]);
    const result = await searchLore({ list: "all", query: MID, limit: 10, offset: 0 });
    expect(result.count).toBe(1);
    expect(result.items[0]).toMatchObject({ email: "devnull+dormancygrace.gmail.com@kernel.org", relay: true });
  });

  it("reads past the page to fill it with distinct messages", async () => {
    stubFeed([
      entry({ message_id: "a@example.com" }), entry({ message_id: "a@example.com" }),
      entry({ message_id: "b@example.com" }), entry({ message_id: "c@example.com" })
    ]);
    const result = await searchLore({ list: "all", query: "x", limit: 2, offset: 0 });
    expect(result.items.map((item) => item.message_id)).toEqual(["a@example.com", "b@example.com"]);
    expect(result.duplicates_removed).toBe(1);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(3); // the next call starts at "c", not at a copy of "a"
  });

  it("says there is nothing more once lore returns a short page", async () => {
    stubFeed([entry({ message_id: "a@example.com" }), entry({ message_id: "a@example.com" }), entry({ message_id: "b@example.com" })]);
    const result = await searchLore({ list: "all", query: "x", limit: 3, offset: 0 });
    expect(result.count).toBe(2);
    expect(result.duplicates_removed).toBe(1);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeNull();
  });

  it("does not merge two different messages that share a subject", async () => {
    stubFeed([entry({ message_id: "a@example.com" }), entry({ message_id: "b@example.com" })]);
    const result = await searchLore({ list: "all", query: "x", limit: 10, offset: 0 });
    expect(result.count).toBe(2);
    expect(result.duplicates_removed).toBe(0);
  });
});

describe("the identity helpers", () => {
  it("uses the Message-ID without its angle brackets, keeping case", () => {
    expect(messageIdKey("<AbC@example.com>")).toBe("AbC@example.com");
    expect(messageIdKey("  <a@b>  ")).toBe("a@b");
    expect(messageIdKey("<a@b> (Someone's message of \"Mon, 9 Mar 2026\")")).toBe("a@b");
    expect(messageIdKey("")).toBeNull();
    expect(messageIdKey(null)).toBeNull();
  });

  it("recognizes a relay's copy", () => {
    expect(isRelayCopy({ author: "Gleb Pesin via B4 Relay", email: "devnull+x@kernel.org" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin", email: "devnull+x@kernel.org" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin via B4 Relay", email: "g@example.com" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin", email: "dormancygrace@gmail.com" })).toBe(false);
  });
});
