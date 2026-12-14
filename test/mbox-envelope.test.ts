import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { fetchRawMessage, parseRawMessage } from "../src/lore/client.ts";
import { parseLoreMessage } from "../src/lore/email.ts";
import { splitMboxrd, stripMboxEnvelope } from "../src/lore/mbox.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";
import { fixture } from "./fixtures.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => vi.unstubAllGlobals());

/**
 * THE MESSAGE-ID OF THE FIXTURE. lore serves /all/<id>/raw as an mbox of one message: public-inbox
 * writes "From mboxrd@z Thu Jan  1 00:00:00 1970" and then the message (PublicInbox::Mbox::msg_hdr),
 * and mboxrd-quotes the body (msg_body). raw-envelope.txt is a real /raw response kept byte for
 * byte; raw-envelope-thread.mbox.gz is the real t.mbox.gz of the same thread.
 */
const RAW_FIXTURE_HEADER_ID = "<2587e8fc-018d-426a-8459-4e88e733a38c@rock-chips.com>";
/** The same id without the angle brackets: identity fields are bare, the headers keep the raw value. */
const RAW_FIXTURE_MESSAGE_ID = "2587e8fc-018d-426a-8459-4e88e733a38c@rock-chips.com";

const isEnvelopeHeader = (header: { name: string }): boolean => header.name.startsWith("From mboxrd");

async function mboxChunks(name: string): Promise<ParsedLoreMessage[]> {
  const mbox = new Uint8Array(gunzipSync(fixture(name)));
  const parsed: ParsedLoreMessage[] = [];
  for (const chunk of splitMboxrd(mbox)) parsed.push(await parseLoreMessage(chunk));
  return parsed;
}

describe("stripMboxEnvelope", () => {
  it("removes the envelope line public-inbox writes", () => {
    for (const eol of ["\n", "\r\n"]) {
      const text = `From mboxrd@z Thu Jan  1 00:00:00 1970${eol}From: dev@example.com${eol}Subject: x${eol}${eol}body${eol}`;
      expect(decoder.decode(stripMboxEnvelope(encoder.encode(text))))
        .toBe(`From: dev@example.com${eol}Subject: x${eol}${eol}body${eol}`);
    }
  });

  it("leaves a message without an envelope untouched", () => {
    const cases = [
      "From: dev@example.com\nSubject: x\n\nbody\n", // a From *header* is not an envelope
      "Subject: x\n\nFrom the maintainer:\nFrom here on\n", // "From " lines in the body
      "" // nothing to strip
    ];
    for (const text of cases) {
      expect(decoder.decode(stripMboxEnvelope(encoder.encode(text)))).toBe(text);
    }
  });
});

describe("one message, the two ways lore serves it", () => {
  it("lore_get_message's own path (fetch /raw, then parse) sees no envelope", async () => {
    const body = fixture("raw-envelope.txt");
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(body.slice().buffer as ArrayBuffer, {
        status: 200, headers: { "content-type": "text/plain; charset=UTF-8" }
      })
    ));
    const { messageId, bytes } = await fetchRawMessage(
      "https://lore.kernel.org/all/2587e8fc-018d-426a-8459-4e88e733a38c%40rock-chips.com/raw"
    );
    const parsed = await parseLoreMessage(bytes, { fallbackMessageId: messageId, includeRaw: true });
    expect(parsed.headers.filter(isEnvelopeHeader)).toEqual([]);
    expect(parsed.message_id).toBe(RAW_FIXTURE_MESSAGE_ID);
    // The raw header value survives in the headers, so normalizing the identity loses nothing.
    expect(parsed.headers.find((header) => header.name.toLowerCase() === "message-id")?.value.trim())
      .toBe(RAW_FIXTURE_HEADER_ID);
    expect(parsed.raw!.startsWith("From mboxrd")).toBe(false);
  });

  it("parses the same whether it came from /raw or from the thread mbox", async () => {
    const fromRaw = await parseLoreMessage(fixture("raw-envelope.txt"), { includeRaw: false });
    const fromMbox = (await mboxChunks("raw-envelope-thread.mbox.gz"))
      .find((message) => message.message_id === RAW_FIXTURE_MESSAGE_ID);
    expect(fromMbox).toBeDefined();
    expect(fromRaw).toEqual(fromMbox);
  });

  it("reports real headers, never the mbox envelope", async () => {
    const parsed = await parseLoreMessage(fixture("raw-envelope.txt"), { includeRaw: false });
    expect(parsed.headers.filter(isEnvelopeHeader)).toEqual([]);
    expect(parsed.message_id).toBe(RAW_FIXTURE_MESSAGE_ID);
    // The raw header value survives in the headers, so normalizing the identity loses nothing.
    expect(parsed.headers.find((header) => header.name.toLowerCase() === "message-id")?.value.trim())
      .toBe(RAW_FIXTURE_HEADER_ID);
    expect(parsed.subject).toMatch(/^Re: \[RFC\] PCIe host controller async probe/);
    expect((parsed.from as { address?: string }).address).toBe("shawn.lin@rock-chips.com");
    expect(parsed.headers.map((header) => header.name)).toContain("Authentication-Results");
    expect(parsed.body.startsWith("Hi Hans")).toBe(true);
  });

  it("normalizes every message of a real thread, not just the raw one", async () => {
    const parsed = await mboxChunks("raw-envelope-thread.mbox.gz");
    expect(parsed.length).toBeGreaterThan(5);
    for (const message of parsed) {
      expect(message.headers.filter(isEnvelopeHeader), message.message_id ?? "?").toEqual([]);
      expect(message.subject, message.message_id ?? "?").toBeTruthy();
      expect(message.message_id).toMatch(/^[^<>@\s]+@[^<>\s]+$/);
    }
  });

  it("returns raw as a plain RFC 5322 message (no envelope, body unquoted)", async () => {
    const parsed = await parseLoreMessage(fixture("raw-envelope.txt"), { includeRaw: true });
    expect(parsed.raw).toBeDefined();
    expect(parsed.raw!.startsWith("From mboxrd")).toBe(false);
    expect(parsed.raw!.startsWith("Authentication-Results:")).toBe(true);
    expect(parsed.raw_truncated).toBe(false);
  });
});

describe("mboxrd body quoting in a single message", () => {
  const wire = (body: string): Uint8Array => encoder.encode(
    "From mboxrd@z Thu Jan  1 00:00:00 1970\n" +
    "From: Dev <dev@example.com>\nSubject: quoting\nMessage-ID: <q@example.com>\n\n" + body
  );

  it("reverses one level of >From quoting, as the thread path always did", async () => {
    // On the wire each of these lines carries one extra ">" (PublicInbox::Mbox::msg_body), so the
    // author's "From the docs:" is served as ">From the docs:".
    const parsed = await parseLoreMessage(wire(
      ">From the docs:\n>>From a quoted line\n>>>From a doubly quoted line\nplain line\n"
    ), { includeRaw: false });
    expect(parsed.body).toBe("From the docs:\n>From a quoted line\n>>From a doubly quoted line\nplain line\n");
  });

  it("does not touch the headers", async () => {
    const parsed = await parseLoreMessage(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\n" +
      "From: Dev <dev@example.com>\nSubject: >From the subject\nMessage-ID: <h@example.com>\n\nbody\n"
    ), { includeRaw: false });
    expect(parsed.subject).toBe(">From the subject");
    expect(parsed.headers.some((header) => header.value === ">From the subject")).toBe(true);
  });

  it("unescapes a quoted block inside a MIME part", async () => {
    const multipart = encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\r\n" +
      "From: Dev <dev@example.com>\r\nSubject: quoted part\r\nMessage-ID: <m@example.com>\r\n" +
      "Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n" +
      "--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" +
      ">From the archive:\r\n>From line two\r\n" +
      "\r\n--b--\r\n"
    );
    const parsed = await parseLoreMessage(multipart, { includeRaw: false });
    expect(parsed.body).toContain("From the archive:");
    expect(parsed.body).toContain("From line two");
  });
});

describe("headers that used to be mistaken for the envelope", () => {
  it("keeps every List-Id when a message was delivered to several lists", async () => {
    const parsed = await parseLoreMessage(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\n" +
      "From: Dev <dev@example.com>\nSubject: cross-posted\nMessage-ID: <x@example.com>\n" +
      "List-Id: <linux-mediatek.lists.infradead.org>\nList-Id: <linux-arm-kernel.lists.infradead.org>\n\nbody\n"
    ), { includeRaw: false });
    expect(parsed.mailing_list).toBe("<linux-mediatek.lists.infradead.org>");
    expect(parsed.headers.filter((header) => header.name === "List-Id")).toHaveLength(2);
  });

  it("survives odd MIME headers without inventing a From header", async () => {
    const parsed = await parseLoreMessage(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\n" +
      "From: Dev <dev@example.com>\nSubject: odd headers\nMessage-ID: <o@example.com>\n" +
      "Date: not a date\nContent-Type: text/plain; charset=nonsense-charset\n" +
      "Content-Transfer-Encoding: 8bit\n\nbody text\n"
    ), { includeRaw: false });
    expect(parsed.headers.filter(isEnvelopeHeader)).toEqual([]);
    expect(parsed.subject).toBe("odd headers");
    expect(parsed.charset).toBe("nonsense-charset");
    expect(parsed.body).toContain("body text");
  });

  it("decodes HTML entities in one pass, so an escaped &lt; survives", async () => {
    // "<p>a &amp;lt; b</p>" says the text is "a &lt; b". Decoding "&amp;" first and "&lt;"
    // afterwards produced "a < b", corrupting any mail that quotes HTML or XML.
    const parsed = await parseLoreMessage(encoder.encode(
      "From mboxrd@z Thu Jan  1 00:00:00 1970\n" +
      "From: Dev <dev@example.com>\nSubject: html body\nMessage-ID: <h@example.com>\n" +
      "Content-Type: text/html; charset=utf-8\n\n<p>a &amp;lt; b</p><p>&amp;amp; c</p>\n"
    ), { includeRaw: false });
    expect(parsed.body).toContain("a &lt; b");
    // "&amp;amp;" is the literal text "&amp;": one decode, not two.
    expect(parsed.body).toContain("&amp; c");
  });
});

describe("a /raw response holding several inbox copies of one message", () => {
  const MID = "20261213-mt6797-power-domains-v1-3-2bb5854f6ed2@protonmail.ch";
  const SEP = "From mboxrd@z Thu Jan  1 00:00:00 1970\n";

  // The B4 Relay endpoint archive (b4-sent.feeds.kernel.org): From is the author, the relay trail is
  // X-Endpoint-Received plus the feed List-Id, and there is no X-Original-From / X-Mailing-List yet.
  const relayArchive = [
    "From: Ben Grisdale <bengris32@protonmail.ch>",
    "Date: Sun, 13 Dec 2026 15:26:11 +0000",
    "Subject: [PATCH 3/5] pmdomain: mediatek: Support separate SRAM control registers",
    `Message-Id: <${MID}>`,
    "X-Mailer: b4 0.16.0",
    "X-Endpoint-Received: by B4 Relay for bengris32@protonmail.ch/20261018 with auth_id=1233",
    "List-Id: B4 Relay Submissions <b4-sent.feeds.kernel.org>",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "On some SoCs, a power domain's SRAM bits live in separate registers.",
    "",
    "Signed-off-by: Ben Grisdale <bengris32@protonmail.ch>",
    ""
  ].join("\n");

  // The copy the list server delivered to mfd: From is the relay, X-Original-From names the author,
  // and the list adds X-Mailing-List and the real List-Id. The relay prepends the author From to the body.
  const listDelivery = [
    "From: Ben Grisdale via B4 Relay <devnull+bengris32.protonmail.ch@kernel.org>",
    "Date: Sun, 13 Dec 2026 15:26:11 +0000",
    "Subject: [PATCH 3/5] pmdomain: mediatek: Support separate SRAM control registers",
    "X-Mailing-List: mfd@lists.linux.dev",
    "List-Id: <mfd.lists.linux.dev>",
    "X-Endpoint-Received: by B4 Relay for bengris32@protonmail.ch/20261018 with auth_id=1233",
    "X-Original-From: Ben Grisdale <bengris32@protonmail.ch>",
    "Reply-To: bengris32@protonmail.ch",
    "Content-Type: text/plain; charset=utf-8",
    `Message-Id: <${MID}>`,
    "",
    "From: Ben Grisdale <bengris32@protonmail.ch>",
    "",
    "On some SoCs, a power domain's SRAM bits live in separate registers.",
    "",
    "Signed-off-by: Ben Grisdale <bengris32@protonmail.ch>",
    ""
  ].join("\n");

  const rawMbox = (order: "archive-first" | "list-first"): Uint8Array => {
    const mbox = order === "archive-first"
      ? SEP + relayArchive + SEP + listDelivery
      : SEP + listDelivery + SEP + relayArchive;
    return encoder.encode(mbox);
  };

  it("reports the list-delivered copy (real List-Id, X-Original-From), not the relay feed archive", async () => {
    for (const order of ["archive-first", "list-first"] as const) {
      const parsed = await parseRawMessage(MID, rawMbox(order), { includeRaw: false });
      expect(parsed.message_id, order).toBe(MID);
      expect(parsed.mailing_list, order).toBe("<mfd.lists.linux.dev>");
      expect(parsed.original_from, order).toEqual({ name: "Ben Grisdale", address: "bengris32@protonmail.ch" });
      expect((parsed.from as { address?: string }).address, order)
        .toBe("devnull+bengris32.protonmail.ch@kernel.org");
      expect(parsed.headers.find((h) => h.name.toLowerCase() === "x-mailing-list")?.value, order)
        .toBe("mfd@lists.linux.dev");
      expect(parsed.headers.find((h) => h.name.toLowerCase() === "list-id")?.value, order)
        .toBe("<mfd.lists.linux.dev>");
      // The second mbox copy used to be parsed as the tail of the first body, so its list/relay
      // headers and envelope leaked into the text. After splitting, the body is just the patch.
      expect(parsed.body, order).not.toMatch(/X-Mailing-List/i);
      expect(parsed.body, order).not.toMatch(/X-Original-From/i);
      expect(parsed.body, order).not.toMatch(/From mboxrd@z/);
      expect(parsed.body, order).not.toMatch(/^List-Id:/im);
      expect(parsed.body, order).not.toMatch(/devnull\+/i);
      expect(parsed.body, order).not.toMatch(/b4-sent\.feeds\.kernel\.org/i);
      expect(parsed.body, order).toContain("On some SoCs");
      expect(parsed.body, order).toContain("Signed-off-by: Ben Grisdale");
    }
  });

  it("leaves a single-copy /raw response on the unchanged single-message path", async () => {
    const parsed = await parseRawMessage(MID, encoder.encode(SEP + relayArchive), { includeRaw: false });
    expect(parsed.message_id).toBe(MID);
    expect((parsed.from as { address?: string }).address).toBe("bengris32@protonmail.ch");
    expect(parsed.original_from ?? null).toBeNull();
  });
});
