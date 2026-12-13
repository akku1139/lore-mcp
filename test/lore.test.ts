import { describe, expect, it } from "./harness.ts";
import { parseAtomFeed } from "../src/lore/atom.ts";
import { MAX_MESSAGE_ID_CHARS, normalizeMessageId, validateListName } from "../src/lore/message-id.ts";
import { splitMboxrd, unescapeMboxrd } from "../src/lore/mbox.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("normalizeMessageId", () => {
  it("accepts a Message-ID and strips angle brackets", () => {
    expect(normalizeMessageId("<abc@example.com>")).toBe("abc@example.com");
  });

  it("accepts Public Inbox /r/ and /list/ URLs", () => {
    expect(normalizeMessageId("https://lore.kernel.org/r/abc%40example.com")).toBe("abc@example.com");
    expect(normalizeMessageId("https://lore.kernel.org/linux-kernel/abc%40example.com/raw")).toBe("abc@example.com");
  });

  it("accepts the thread-view URLs lore's own pages link to", () => {
    // "/all/<id>/T/" is what the browser URL bar shows for a message: it must not decide whether the
    // same Message-ID is usable.
    expect(normalizeMessageId("https://lore.kernel.org/all/abc%40example.com/T/")).toBe("abc@example.com");
    expect(normalizeMessageId("https://lore.kernel.org/all/abc%40example.com/t/")).toBe("abc@example.com");
    expect(normalizeMessageId("https://lore.kernel.org/linux-kernel/abc%40example.com/t")).toBe("abc@example.com");
    expect(() => normalizeMessageId("https://lore.kernel.org/all/abc%40example.com/unsupported")).toThrow();
  });

  it("refuses an id over the published bound with a message that names it", () => {
    // The schema advertises this bound, so a caller must not be told "Invalid Message-ID" by the
    // layer below for an id the schema had accepted.
    expect(() => normalizeMessageId(`${"a".repeat(MAX_MESSAGE_ID_CHARS)}@x`)).toThrow(new RegExp(String(MAX_MESSAGE_ID_CHARS)));
    expect(MAX_MESSAGE_ID_CHARS).toBe(998);
  });

  it("rejects hostname suffix spoofing and plain HTTP", () => {
    expect(() => normalizeMessageId("https://lore.kernel.org.attacker.invalid/r/a%40b")).toThrow();
    expect(() => normalizeMessageId("http://lore.kernel.org/r/a%40b")).toThrow();
  });

  it("validates list names", () => {
    expect(validateListName("linux-arm-kernel")).toBe("linux-arm-kernel");
    expect(() => validateListName("../all")).toThrow();
  });
});

describe("parseAtomFeed", () => {
  it("extracts Atom result fields and an actionable Message-ID", () => {
    const xml = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
        <opensearch:totalResults>1</opensearch:totalResults>
        <entry>
          <title>clk: fix parent name</title>
          <id>urn:public-inbox:linux-clk:abc@example.com</id>
          <updated>2026-12-01T10:00:00Z</updated>
          <author><name>Akari</name><email>akari@example.com</email></author>
          <link rel="alternate" href="https://lore.kernel.org/all/abc%40example.com/" />
          <content type="html">&lt;p&gt;Patch &amp;amp; review&lt;/p&gt;</content>
        </entry>
      </feed>`;
    const feed = parseAtomFeed(xml);
    expect(feed.total).toBe(1);
    expect(feed.items[0]?.subject).toBe("clk: fix parent name");
    expect(feed.items[0]?.message_id).toBe("abc@example.com");
    expect(feed.items[0]?.snippet).toBe("Patch & review");
  });
});

describe("mboxrd", () => {
  it("splits messages and reverses one level of mboxrd quoting", () => {
    const mbox = encoder.encode(
      "From mboxrd@z Mon Dec  1 10:00:00 2026\r\nSubject: one\r\n\r\nhello\r\n>From quoted body\r\n" +
      "From mboxrd@z Mon Dec  1 11:00:00 2026\r\nSubject: two\r\n\r\nsecond\r\n"
    );
    const messages = splitMboxrd(mbox);
    expect(messages).toHaveLength(2);
    expect(decoder.decode(unescapeMboxrd(messages[0]!))).toContain("\r\nFrom quoted body\r\n");
    expect(decoder.decode(messages[1]!)).toContain("Subject: two");
  });
});
