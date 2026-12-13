import { describe, expect, it } from "./harness.ts";
import { diffMask, isDiffLine, recordOf, type ThreadRecord } from "../src/lore/records.ts";
import { isDiffStart } from "../src/lore/diff.ts";
import { buildThreadPage, stripDiff } from "../src/lore/thread.ts";
import { patchStatusResult } from "../src/lore/analysis.ts";
import type { ParsedLoreMessage } from "../src/lore/types.ts";
import { readFileSync } from "node:fs";

/** A fixture captured from real git output (see the test below for how each was made). */
const fixtureText = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const msg = (id: string, body: string): ParsedLoreMessage => ({
  message_id: `<${id}>`, subject: "Re: [PATCH net 1/1] foo: fix", from: { name: "Rev", address: "rev@x" }, sender: null,
  to: [], cc: [], date: null, in_reply_to: "<p@x>", references: null, mailing_list: null, headers: [],
  content_type: null, transfer_encoding: null, charset: null, body_decoding: "as-is", body_undecodable: false,
  body_note: null, body, body_truncated: false, attachments: []
});
const patch = { ...msg("p@x", "Fix it."), subject: "[PATCH net 1/1] foo: fix", in_reply_to: null };
const state = (body: string) => {
  const records: ThreadRecord[] = [patch, msg("r@x", body)].map((m, i) => recordOf(i, m));
  return patchStatusResult(records, "p@x").target?.state;
};

describe("diff blocks: context lines and headerless diffs", () => {
  it("a single-space context line inside a hunk does not end the block", () => {
    const body = "diff --git a/foo.c b/foo.c\n--- a/foo.c\n+++ b/foo.c\n@@ -1,3 +1,3 @@\n context\n \n-Please fix the locking in v2.\n+new";
    expect(state(body)).toBe("posted");
  });

  it("a '+' question inside a hunk, after a context line, is not a question", () => {
    const body = "diff --git a/foo.c b/foo.c\n@@ -1,2 +1,3 @@\n context\n \n+what is this?";
    const r = recordOf(0, msg("q@x", body));
    expect(r.questions).toEqual([]);
  });

  it("a unified diff without git headers is protected too", () => {
    const body = "--- a/foo.c\n+++ b/foo.c\n@@ -1 +1 @@\n-Please fix the locking in v2.\n+new";
    expect(state(body)).toBe("posted");
  });

  it("prose after a diff that has no blank line in between is prose again", () => {
    const body = "diff --git a/foo.c b/foo.c\n@@ -1 +1 @@\n+new\nPlease fix the locking in v2.";
    expect(state(body)).toBe("changes_requested");
  });

  it("the mask is true for every line of a block and false after its end", () => {
    const lines = ["Intro", "diff --git a/x b/x", "@@ -1,2 +1,2 @@", " ctx", "-old", "+new", "", "Prose"];
    expect(diffMask(lines)).toEqual([false, true, true, true, true, true, false, false]);
  });
});

describe("stripDiff uses the same start rule as the status scan", () => {
  it("omits a unified diff that has no git header", () => {
    const body = "Here is the change.\n--- a/foo.c\n+++ b/foo.c\n@@ -1 +1 @@\n-old\n+new\n";
    const stripped = stripDiff(body);
    expect(stripped.removed).toBeGreaterThan(0);
    expect(stripped.text).toContain("Here is the change.");
    expect(stripped.text).toContain("[diff omitted:");
    expect(stripped.text).not.toContain("+++ b/foo.c");
  });

  it("removes exactly the lines diffMask() marks, for every shape of diff", () => {
    for (const body of [
      "text\ndiff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\n",
      "text\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
      "text\n@@ -1 +1 @@\n-a\n+b\n"
    ]) {
      const lines = body.split("\n");
      const mask = diffMask(lines);
      expect(lines.findIndex((_line, index) => isDiffStart(lines, index))).toBe(mask.indexOf(true));
      expect(stripDiff(body).removed).toBe(mask.filter(Boolean).length);
    }
  });

  it("keeps the prose that follows a diff instead of dropping the rest of the message", () => {
    const body = [
      "Here is a change.",
      "diff --git a/foo.c b/foo.c",
      "@@ -1,2 +1,2 @@",
      " context",
      "-old",
      "+new",
      "",
      "Please also update the docs.",
      "Signed-off-by: Dev <dev@x>",
      ""
    ].join("\n");
    const stripped = stripDiff(body);
    expect(stripped.text).toContain("Here is a change.");
    expect(stripped.text).toContain("[diff omitted: 5 lines;");
    expect(stripped.text).toContain("Please also update the docs.");
    expect(stripped.text).toContain("Signed-off-by: Dev <dev@x>");
    expect(stripped.text).not.toContain("+new");
    expect(stripped.removed).toBe(5);
  });

  it("does not treat prose starting with @@ as a diff", () => {
    for (const body of [
      "@@ special syntax marks a placeholder in this template.\nMore explanation follows.\n",
      "We use @@ inline here.\nNothing else.\n"
    ]) {
      expect(diffMask(body.split("\n")).some(Boolean)).toBe(false);
      expect(stripDiff(body)).toEqual({ text: body, removed: 0 });
    }
  });

  it("still accepts a real hunk header, with and without counts", () => {
    for (const header of ["@@ -1 +1 @@", "@@ -12,7 +12,9 @@ static int foo(void)", "@@ -0,0 +1,3 @@ dhcp reply"]) {
      expect(diffMask(["@@ -1 +1 @@ context".replace("@@ -1 +1 @@", header)])).toEqual([true]);
    }
    for (const header of ["@@ special syntax", "@@ TODO @@", "@@-1 +1@@"]) {
      expect(diffMask([header])).toEqual([false]);
    }
  });

  it("does not treat a dashes line without a +++ line as a diff", () => {
    for (const body of [
      "before\n--- not a diff header\n--- another\n\nafter\n",
      "as requested, see below\n---\n\nend\n"
    ]) {
      expect(stripDiff(body)).toEqual({ text: body, removed: 0 });
    }
  });

  it("the thread page omits a headerless diff unless include_diff is set", () => {
    const parsed = msg("p@x", "Cover text.\n--- a/foo.c\n+++ b/foo.c\n@@ -1 +1 @@\n-old\n+new\n");
    const base = { bodyMode: "full" as const, includeQuoted: false, offset: 0, limit: 10 };
    const omitted = buildThreadPage("p@x", [parsed], { ...base, includeDiff: false });
    expect(omitted.messages[0]!.body).toContain("[diff omitted:");
    expect(omitted.messages[0]!.body).not.toContain("+++ b/foo.c");
    expect(omitted.messages[0]!.diff_lines_omitted).toBeGreaterThan(0);
    const shown = buildThreadPage("p@x", [parsed], { ...base, includeDiff: true });
    expect(shown.messages[0]!.body).toContain("+++ b/foo.c");
  });
});

describe("prose starting with @@ is not a diff anywhere", () => {
  it("does not hide a verdict written on such a line", () => {
    const body = "@@ special syntax marks a placeholder here.\n\nGood point, but please fix the locking.";
    expect(isDiffLine("@@ special syntax marks a placeholder here.", false)).toBe(false);
    expect(isDiffLine("@@ -1,3 +1,4 @@", false)).toBe(true);
    expect(state(body)).toBe("changes_requested");
  });
});

describe("a bullet written right under a hunk", () => {
  const body = "diff --git a/foo.c b/foo.c\n@@ -1 +1 @@\n-old\n+new\n- Please fix the locking in v2.";

  it("is prose, because the hunk header's line counts are used up", () => {
    const lines = body.split("\n");
    expect(diffMask(lines).at(-1)).toBe(false);
  });

  it("survives stripDiff instead of being omitted with the diff", () => {
    const stripped = stripDiff(body);
    expect(stripped.text).toContain("- Please fix the locking in v2.");
    expect(stripped.text).toContain("[diff omitted: 4 lines;");
  });

  it("still counts for the status scan", () => {
    expect(state(body)).toBe("changes_requested");
  });

  it("is not revived from inside a hunk that declared more lines", () => {
    // Here the bullet really is a removed line: the hunk says two old lines.
    const inside = "diff --git a/foo.c b/foo.c\n@@ -1,2 +1 @@\n-old\n- Please fix the locking in v2.\n+new";
    expect(state(inside)).toBe("posted");
  });
});

describe("several diff blocks in one body", () => {
  it("keeps the hunkless-fragment fallback per block, not per body", () => {
    const lines = [
      "Intro",
      "diff --git a/x b/x",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
      "More prose",
      "diff --git a/y b/y",
      "+fragment without a hunk header"
    ];
    expect(diffMask(lines)).toEqual([false, true, true, true, true, false, false, true, true]);
  });
});

describe("binary patches, from real git output", () => {
  // git diff --binary on a 300-byte file whose 4 middle bytes changed. "delta 23" is the size of
  // the delta, not a line count: each direction is a single base85 line, and a blank line ends it.
  const delta = fixtureText("git-binary-delta.diff");
  // git diff --binary after emptying the same file. "literal 0" still has one payload line, and the
  // reverse direction ("literal 300") follows the blank line.
  const emptied = fixtureText("git-binary-literal-zero.diff");

  /** Every line git wrote, ignoring the empty entry after the file's last newline. */
  const contentMask = (text: string): { lines: string[]; mask: boolean[] } => {
    const lines = text.split("\n");
    const withoutTrailer = lines.slice(0, lines.at(-1) === "" ? -1 : undefined);
    return { lines: withoutTrailer, mask: diffMask(lines).slice(0, withoutTrailer.length) };
  };

  it("masks every line of a delta patch, including the reverse block", () => {
    const { lines, mask } = contentMask(delta);
    expect(lines.filter((l) => l.startsWith("delta "))).toHaveLength(2);
    expect(mask.every(Boolean)).toBe(true);
    const payload = lines.filter((l) =>
      l !== "" && !/^(?:diff |index |GIT binary patch$|(?:literal|delta) )/.test(l));
    expect(payload).toHaveLength(2); // one base85 line per direction, not "delta 23" lines
  });

  it("masks the payload of literal 0, which the declared size cannot predict", () => {
    const { lines, mask } = contentMask(emptied);
    const zero = lines.indexOf("literal 0");
    expect(zero).toBeGreaterThan(0);
    expect(lines[zero + 1]).toBe("HcmV?d00001");
    expect(mask[zero + 1]).toBe(true);
    expect(mask.every(Boolean)).toBe(true);
    expect(lines).toContain("literal 300");
  });

  it("keeps the prose written under a binary patch", () => {
    const stripped = stripDiff(`${delta}\nThanks, applying.\n`);
    expect(stripped.text).toContain("Thanks, applying.");
    expect(stripped.text).not.toContain("GIT binary patch");
    expect(stripped.text).not.toContain("delta 23");
    expect(stripped.removed).toBeGreaterThanOrEqual(9);
  });

  it("ends binary mode after the two blocks, so a look-alike line in the reply stays prose", () => {
    // git emits exactly two bodies per "GIT binary patch"; a line such as "delta 23" written by a
    // reviewer afterwards must not reopen a payload.
    // The quoted line follows the second block's empty line directly, with no prose in between.
    const body = `${delta}delta 23\nThat was the binary part.\n`;
    const lines = body.split("\n");
    const quoted = lines.lastIndexOf("delta 23");
    expect(diffMask(lines)[quoted], "a quoted \"delta 23\" is prose, not a payload header").toBe(false);
    expect(diffMask(lines).at(-2)).toBe(false);
  });

  it("restarts the two blocks for a second binary file", () => {
    const lines = `${delta}${emptied}`.split("\n");
    const mask = diffMask(lines);
    expect(lines.filter((l) => l.startsWith("GIT binary patch"))).toHaveLength(2);
    for (let i = 0; i < lines.length - 1; i += 1) expect(mask[i], `line ${i}: ${lines[i]}`).toBe(true);
  });

  it("rejects a payload line whose characters are not in git's base85 alphabet", () => {
    // Same length as a real 8-byte line ("H" + 10 characters), but with a quote, which encode_85()
    // cannot produce.
    const lines = ["diff --git a/x b/x", "GIT binary patch", "literal 8", 'HcmZQzU|"9x', "Prose"];
    expect(diffMask(lines)).toEqual([true, true, true, false, false]);
    const valid = ["diff --git a/x b/x", "GIT binary patch", "literal 8", "HcmZQzU|?9x", "Prose"];
    expect(diffMask(valid)).toEqual([true, true, true, true, false]);
  });

  it("stops at prose even if a block's empty line was lost", () => {
    // A real payload line (41 chars: the head character says how many bytes it carries), then prose
    // that is not base85-shaped, so the block ends there instead of eating the reply.
    const payload = "fcmZ3(w1$aqsqZNXRfFBKxxza4t|@QilVbz`VR{G6";
    const lines = ["diff --git a/x b/x", "GIT binary patch", "delta 23", payload, "Thanks, applied."];
    expect(diffMask(lines)).toEqual([true, true, true, true, false]);
  });
});

describe("combined (merge) diffs, from real git output", () => {
  // git show --cc of a two-parent merge that changed the same line in both branches. The hunk
  // declares 5/5/5 lines and has seven payload lines: each parent contributes its own version.
  const combined = fixtureText("git-combined-merge.diff");

  it("masks the whole combined patch", () => {
    const lines = combined.split("\n");
    const mask = diffMask(lines);
    expect(lines[0]).toBe("diff --cc f.c");
    expect(lines[4]).toBe("@@@ -1,5 -1,5 +1,5 @@@");
    for (let i = 0; i < 12; i += 1) expect(mask[i], `line ${i}: ${lines[i]}`).toBe(true);
    expect(mask[12]).toBe(false); // the empty entry after the final newline
  });

  it("keeps a bullet written under it, because the declared ranges are used up", () => {
    const stripped = stripDiff(`${combined}- Please fix the locking in v2.\n`);
    expect(stripped.text).toContain("- Please fix the locking in v2.");
    expect(stripped.text).not.toContain("TWO-merged");
    expect(stripped.removed).toBe(12);
  });

  it("does not treat a line that only looks like a combined header as one", () => {
    expect(diffMask(["@@@ not a hunk header @@@", "Prose"])).toEqual([false, false]);
  });
});

describe("extended headers", () => {
  it("masks copy and dissimilarity headers", () => {
    const lines = [
      "diff --git a/a.c b/b.c",
      "similarity index 90%",
      "rename from a/a.c",
      "rename to b/b.c",
      "diff --git a/c.c b/d.c",
      "dissimilarity index 20%",
      "copy from c.c",
      "copy to d.c",
      "",
      "Prose"
    ];
    expect(diffMask(lines)).toEqual([true, true, true, true, true, true, true, true, false, false]);
  });
});

describe("a binary file and a text file in the same patch", () => {
  it("switches back to hunk handling for the text diff", () => {
    const payload = "fcmZ3(w1$aqsqZNXRfFBKxxza4t|@QilVbz`VR{G6";
    const lines = [
      "diff --git a/logo.bin b/logo.bin",
      "GIT binary patch",
      "delta 23",
      payload,
      "",
      "diff --git a/f.c b/f.c",
      "--- a/f.c",
      "+++ b/f.c",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
      "Please review."
    ];
    const mask = diffMask(lines);
    for (let i = 0; i < 11; i += 1) expect(mask[i], `line ${i}: ${lines[i]}`).toBe(true);
    expect(mask[12]).toBe(false);
  });
});
