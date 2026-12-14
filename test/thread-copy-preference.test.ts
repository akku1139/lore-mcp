import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { loadThreadPage, loadThreadRecords } from "../src/lore/client.ts";

const SEP = "From mboxrd@z Thu Jan  1 00:00:00 1970\n";
const encoder = new TextEncoder();
const PATCH_ID = "p1@x";
const COVER_ID = "c@x";

// The B4 Relay endpoint archive copy: the author's own From, the relay feed List-Id, an endpoint
// trail, and none of the list headers (no X-Mailing-List / X-Original-From). This is what
// b4-sent.feeds.kernel.org archives and what lore serves first in the thread mbox.
const sentCopy = [
  "From: Ben Grisdale <bengris32@protonmail.ch>",
  "Date: Mon, 1 Dec 2026 00:00:00 +0000",
  "Subject: [PATCH 1/1] foo: fix the thing",
  `Message-ID: <${PATCH_ID}>`,
  `In-Reply-To: <${COVER_ID}>`,
  `References: <${COVER_ID}>`,
  "X-Mailer: b4",
  "X-Endpoint-Received: by B4 Relay for bengris32@protonmail.ch",
  "List-Id: B4 Relay Submissions <b4-sent.feeds.kernel.org>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "patch body",
  ""
].join("\n");

// The list-delivered copy: From is the relay, the author is restored in X-Original-From, and the
// list server added X-Mailing-List and the real List-Id. It arrives second in the archive.
const listCopy = [
  "From: Ben Grisdale via B4 Relay <devnull+bengris32.protonmail.ch@kernel.org>",
  "X-Original-From: Ben Grisdale <bengris32@protonmail.ch>",
  "X-Mailing-List: mfd@lists.linux.dev",
  "List-Id: <mfd.lists.linux.dev>",
  "X-Endpoint-Received: by B4 Relay for bengris32@protonmail.ch",
  "Date: Mon, 1 Dec 2026 00:00:00 +0000",
  "Subject: [PATCH 1/1] foo: fix the thing",
  `Message-ID: <${PATCH_ID}>`,
  `In-Reply-To: <${COVER_ID}>`,
  `References: <${COVER_ID}>`,
  "Content-Type: text/plain; charset=utf-8",
  "",
  "patch body",
  ""
].join("\n");

function stubThreadMbox(messages: string[]): void {
  const gz = gzipSync(encoder.encode(messages.map((m) => SEP + m).join("")));
  // Copy into an exact standalone ArrayBuffer: a small gzipSync Buffer can be a view into Node's
  // shared pool, and Buffer.slice() aliases that pool, so handing out .buffer directly appends pool
  // bytes after the gzip member ("trailing junk after compressed stream").
  const body = new Uint8Array(gz);
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(body.buffer as ArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } })
  ));
}

afterEach(() => vi.unstubAllGlobals());

describe("B4 relay copy preference in the thread stream", () => {
  it("keeps the list-delivered page copy over the B4-sent archive without counting it twice", async () => {
    // Real archive order: the b4-sent submission copy first, the mfd list duplicate after it.
    stubThreadMbox([sentCopy, listCopy]);
    const page = await loadThreadPage(PATCH_ID, {
      bodyMode: "headers", includeQuoted: false, includeDiff: false, offset: 0, limit: 10
    });

    expect(page.total_count).toBe(1);
    expect(page.messages).toHaveLength(1);
    const m = page.messages[0]!;
    expect(m.message_id).toBe(PATCH_ID);
    expect(m.mailing_list).toBe("<mfd.lists.linux.dev>");
    expect(m.original_from).toEqual({ name: "Ben Grisdale", address: "bengris32@protonmail.ch" });
    expect(m.from).toMatchObject({ address: "devnull+bengris32.protonmail.ch@kernel.org" });
  });

  it("builds records from the list copy, keeping the list id and the restored author identity", async () => {
    stubThreadMbox([sentCopy, listCopy]);
    const { records } = await loadThreadRecords(PATCH_ID);

    expect(records).toHaveLength(1);
    const r = records[0]!;
    expect(r.message_id).toBe(PATCH_ID);
    expect(r.mailing_list).toBe("<mfd.lists.linux.dev>");
    expect(r.from_email).toBe("devnull+bengris32.protonmail.ch@kernel.org");
    // X-Original-From is applied to the author even though the archived From is the relay.
    expect(r.author_email).toBe("bengris32@protonmail.ch");
  });
});
