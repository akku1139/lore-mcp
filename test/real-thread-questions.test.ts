import { describe, expect, it } from "./harness.ts";
import { fixture } from "./fixtures.ts";
import { splitMboxrd } from "../src/lore/mbox.ts";
import { parseLoreMessage } from "../src/lore/email.ts";
import { questionsOf, recordOf } from "../src/lore/records.ts";

async function recordFromFixture(name: string) {
  const bytes = fixture(name);
  const chunks = splitMboxrd(bytes);
  const msg = await parseLoreMessage(chunks[0]!, { includeRaw: false });
  return recordOf(0, msg);
}

describe("real Sashiko review threads: question extraction", () => {
  it("extracts all nine findings, including inline question marks and wrapped lines", async () => {
    const r = await recordFromFixture("sashiko-vdisc-268514.eml");
    expect(r.review_report).toMatchObject({ findings: 9 });
    expect(r.questions).toHaveLength(9);
    expect(r.questions).toContain(
      "Should this return -EPROBE_DEFER instead of -ENODEV when irq_find_host() returns NULL?"
    );
    expect(r.questions).toContain("Can hwdata be NULL here?");
    for (const q of r.questions) expect(q.endsWith("?")).toBe(true);
  });

  it("preserves a long human question instead of hard-cutting at 300 chars", async () => {
    const r = await recordFromFixture("asus-vivobook-reply.eml");
    expect(r.questions).toHaveLength(1);
    const q = r.questions[0]!;
    expect(q.length).toBeGreaterThan(300);
    expect(q).toContain("amd-pmf");
    expect(q.endsWith("?")).toBe(true);
    expect(q.endsWith("a separate a")).toBe(false);
  });

  it("splits the ip_tunnel review questions and skips ternary code excerpts", async () => {
    const r = await recordFromFixture("ip-tunnel-sashiko-179724977732.eml");
    expect(r.review_report).toMatchObject({ findings: 2 });
    // The bot's indented code quote with a C ternary "?" is not read as a prose question.
    expect(r.questions.some((q) => q.includes("frag_off"))).toBe(false);
    expect(r.questions).toContain("Does this clamp change behaviour in that locked case too?");
    expect(r.questions).toContain("Failing that, could the commit log describe this side effect?");
    expect(r.questions).toHaveLength(6);
  });

  it("splits two short questions asked together in one paragraph (U-Boot report)", () => {
    const text =
      "Is there an issue with this series? I've had plenty of similar lwip related series merged recently and those were fine right?";
    expect(questionsOf([text])).toEqual([
      "Is there an issue with this series?",
      "I've had plenty of similar lwip related series merged recently and those were fine right?"
    ]);
  });
});

describe("real zero-finding Sashiko completion", () => {
  it("recognizes 'reviewed ... found no issues' as a clean review report", async () => {
    const r = await recordFromFixture("sashiko-rtc-268482.eml");
    expect(r.review_report).toMatchObject({
      findings: 0,
      clean: true,
      severities: { critical: 0, high: 0, medium: 0, low: 0 }
    });
    expect(r.questions).toEqual([]);
  });
});
