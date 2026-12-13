import { afterEach, describe, expect, it, vi } from "vitest";
import { searchLore } from "../src/lore/client";
import { dedupeByIdentity, isRelayCopy, messageIdKey } from "../src/lore/identity";
import type { LoreSearchItem } from "../src/lore/types";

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

function stubFeed(items: LoreSearchItem[]): void {
  const xml = atomFeed(items);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(xml, {
    status: 200, headers: { "content-type": "application/atom+xml" }
  })));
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
    stubFeed([relayCopy, authorCopy]);
    const result = await searchLore({ list: "all", query: MID, limit: 10, offset: 0 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.email).toBe("dormancygrace@gmail.com");
  });

  it("marks the entry as a relay copy when it is the only copy there is", async () => {
    stubFeed([relayCopy]);
    const result = await searchLore({ list: "all", query: MID, limit: 10, offset: 0 });
    expect(result.count).toBe(1);
    expect(result.items[0]).toMatchObject({ email: "devnull+dormancygrace.gmail.com@kernel.org", relay: true });
  });

  it("still reports more results when lore filled the page before de-duplicating", async () => {
    stubFeed([entry({ message_id: "a@example.com" }), entry({ message_id: "a@example.com" }), entry({ message_id: "b@example.com" })]);
    const result = await searchLore({ list: "all", query: "x", limit: 3, offset: 0 });
    expect(result.count).toBe(2);
    expect(result.duplicates_removed).toBe(1);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(3);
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
    expect(messageIdKey("")).toBeNull();
    expect(messageIdKey(null)).toBeNull();
  });

  it("recognizes a relay's copy", () => {
    expect(isRelayCopy({ author: "Gleb Pesin via B4 Relay", email: "devnull+x@kernel.org" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin", email: "devnull+x@kernel.org" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin via B4 Relay", email: "g@example.com" })).toBe(true);
    expect(isRelayCopy({ author: "Gleb Pesin", email: "dormancygrace@gmail.com" })).toBe(false);
  });

  it("keeps entries without an identity and preserves order", () => {
    const { items, removed } = dedupeByIdentity(
      [{ id: null, name: "a" }, { id: "x", name: "b" }, { id: null, name: "c" }],
      (item) => item.id,
      () => false
    );
    expect(items.map((item) => item.name)).toEqual(["a", "b", "c"]);
    expect(removed).toBe(0);
  });
});
