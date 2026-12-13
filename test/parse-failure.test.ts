import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "./harness.ts";
import { loadThreadPage, loadThreadRecords } from "../src/lore/client.ts";
import { recoverHeaderFields } from "../src/lore/email.ts";
import { buildSeries } from "../src/lore/series.ts";

const encoder = new TextEncoder();
afterEach(() => vi.unstubAllGlobals());

const SEPARATOR = "From mboxrd@z Thu Jan  1 00:00:00 1970\n";

function stubThread(messages: string[]): void {
  const gz = new Uint8Array(gzipSync(encoder.encode(messages.map((m) => SEPARATOR + m).join(""))));
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(gz.slice().buffer as ArrayBuffer, { status: 200, headers: { "content-type": "application/gzip" } })
  ));
}

const plain = (id: string, subject: string): string =>
  `Message-ID: <${id}>\nSubject: ${subject}\nFrom: Dev <dev@example.com>\n` +
  `Date: Mon, 1 Dec 2026 00:00:00 +0000\n\nordinary body\n`;

/** 40 nested multipart levels; postal-mime's limit is 32, so this message cannot be parsed. */
function deeplyNested(id: string): string {
  let body = "deep body\n";
  for (let i = 39; i >= 0; i -= 1) {
    body = `--b${i}\nContent-Type: multipart/mixed; boundary="b${i + 1}"\n\n${body}\n--b${i}--\n`;
  }
  return `Message-ID: <${id}>\nSubject: Deep one\nFrom: Dev <dev@example.com>\n` +
    `Date: Mon, 1 Dec 2026 00:00:00 +0000\nContent-Type: multipart/mixed; boundary="b0"\n\n${body}`;
}

describe("recoverHeaderFields", () => {
  it("unfolds values and stops at the end of the header block", () => {
    const recovered = recoverHeaderFields(encoder.encode(
      "Message-ID: <b@example.com>\n" +
      "Subject: a subject that\n was folded\n" +
      "In-Reply-To: <p@example.com>\n" +
      "Date: Mon, 1 Dec 2026 00:00:00 +0000\n" +
      "\n" +
      "Subject: this one is in the body and is not a header\n"
    ));
    expect(recovered.message_id).toBe("<b@example.com>");
    expect(recovered.subject).toBe("a subject that was folded");
    expect(recovered.in_reply_to).toBe("<p@example.com>");
    expect(recovered.date).toBe("Mon, 1 Dec 2026 00:00:00 +0000");
  });

  it("returns nulls for a message with no headers at all", () => {
    expect(recoverHeaderFields(encoder.encode("just a body, no fields\n"))).toEqual({
      message_id: null, subject: null, in_reply_to: null, references: null, date: null
    });
  });
});

describe("a message the MIME parser rejects", () => {
  it("keeps its identity and says why it could not be parsed", async () => {
    stubThread([plain("ok@example.com", "Fine one"), deeplyNested("deep@example.com")]);
    const page = await loadThreadPage("ok@example.com", {
      bodyMode: "full", includeQuoted: false, includeDiff: false, offset: 0, limit: 10, maxBodyChars: 100_000, maxTotalChars: 500_000
    });
    const broken = page.messages.find((m) => m.message_id === "<deep@example.com>");
    expect(broken).toBeDefined();
    expect(broken!.parse_error).toMatch(/nesting depth/);
    expect(broken!.subject).toBe("Deep one");
    expect(broken!.body_undecodable).toBe(true);
    expect(broken!.body_omitted_reason).toBe("undecodable");
    expect(broken!.body_note).toMatch(/could not be parsed/);
    expect(broken!.body).toBeNull();
    expect(broken!.original_body_available).toBe(true);
  });

  it("still appears in the records that series / status / summary read", async () => {
    stubThread([plain("ok@example.com", "Fine one"), deeplyNested("deep@example.com")]);
    const { records } = await loadThreadRecords("ok@example.com");
    const broken = records.find((r) => r.message_id === "deep@example.com");
    expect(broken, "a message with a Message-ID must not vanish from the analysis").toBeDefined();
    expect(broken!.body_undecodable).toBe(true);
    expect(broken!.subject).toBe("Deep one");
  });
});

describe("a parse-failed patch that is linked only by References", () => {
  it("stays in its series", async () => {
    // The cover and patch 1 form the series; patch 2 cannot be parsed, so the only thing that ties
    // it to the cover is its References header.
    const cover = plain("cover@example.com", "[PATCH v1 0/2] foo: fixes")
      .replace("ordinary body", "cover letter");
    const patch1 = plain("p1@example.com", "[PATCH v1 1/2] foo: one")
      .replace("Date:", "In-Reply-To: <cover@example.com>\nReferences: <cover@example.com>\nDate:");
    const broken = deeplyNested("p2@example.com").replace(
      "Subject: Deep one\n",
      "Subject: [PATCH v1 2/2] foo: two\nReferences: <cover@example.com>\n"
    );
    stubThread([cover, patch1, broken]);

    const { records } = await loadThreadRecords("cover@example.com");
    const recovered = records.find((r) => r.message_id === "p2@example.com");
    expect(recovered, "the parse-failed patch must keep its Message-ID").toBeDefined();
    expect(recovered!.references).toContain("cover@example.com");

    const series = buildSeries(records, "cover@example.com");
    expect(series.patches.map((p) => p.message_id)).toContain("p2@example.com");
    expect(series.missing_patch_indices).toEqual([]);
  });
});
