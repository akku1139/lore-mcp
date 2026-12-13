import { describe, expect, it } from "vitest";
import { diffMask, isDiffLine, recordOf, type ThreadRecord } from "../src/lore/records";
import { isDiffStart } from "../src/lore/diff";
import { buildThreadPage, stripDiff } from "../src/lore/thread";
import { patchStatusResult } from "../src/lore/analysis";
import type { ParsedLoreMessage } from "../src/lore/types";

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

describe("binary patches", () => {
  const lines = [
    "Please apply.",
    "diff --git a/logo.png b/logo.png",
    "index 1234567..89abcde 100644",
    "GIT binary patch",
    "literal 4",
    "LcmZQzU|?a",
    "LcmZQzU|?b",
    "LcmZQzU|?c",
    "LcmZQzU|?d",
    "",
    "Thanks, and please review the rest."
  ];

  it("masks the literal payload by its declared line count", () => {
    const mask = diffMask(lines);
    expect(mask.slice(1, 9)).toEqual([true, true, true, true, true, true, true, true]);
    expect(mask[0]).toBe(false);
    expect(mask[9]).toBe(false);
    expect(mask[10]).toBe(false);
  });

  it("keeps the prose after the payload", () => {
    const stripped = stripDiff(lines.join("\n"));
    expect(stripped.text).toContain("Please apply.");
    expect(stripped.text).toContain("Thanks, and please review the rest.");
    expect(stripped.text).not.toContain("LcmZQzU|?a");
    expect(stripped.text).toContain("[diff omitted: 8 lines;");
  });

  it("handles delta lines and a payload of zero lines", () => {
    const delta = ["diff --git a/x b/x", "index 111..222", "GIT binary patch", "delta 2", "abc", "def", "", "Prose"];
    expect(diffMask(delta)).toEqual([true, true, true, true, true, true, false, false]);
    const empty = ["diff --git a/x b/x", "GIT binary patch", "literal 0", "HcmV?d00001", "", "Prose"];
    // literal 0 declares no payload lines, so the "HcmV?d00001" placeholder is not part of it.
    expect(diffMask(empty)).toEqual([true, true, true, false, false, false]);
  });
});

describe("combined (merge) diffs", () => {
  // Two parents, three lines each side: a context line, one removed in parent 1 ("- " + content),
  // one added in parent 2 (" +" + content), then a context line.
  const lines = [
    "diff --cc drivers/net/foo.c",
    "index abc123,def456..789abc",
    "--- a/drivers/net/foo.c",
    "+++ b/drivers/net/foo.c",
    "@@@ -1,3 -1,2 +1,3 @@@",
    "  context",
    "- removed in parent one",
    " +added in parent two",
    "- Please fix the locking in v2."
  ];

  it("masks the combined hunk body", () => {
    // The hunk declares 3 old lines for parent 1 (context, removal, " +" line) and 3 result lines,
    // so the bullet after them is prose even though it starts with the same two columns.
    expect(diffMask(lines)).toEqual([true, true, true, true, true, true, true, true, false]);
  });

  it("omits it from the body but keeps the bullet under it", () => {
    const stripped = stripDiff(lines.join("\n"));
    expect(stripped.text).toContain("[diff omitted: 8 lines;");
    expect(stripped.text).not.toContain("removed in parent one");
    expect(stripped.text).toContain("- Please fix the locking in v2.");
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
