import { describe, expect, it } from "vitest";
import { diffMask, recordOf, type ThreadRecord } from "../src/lore/records";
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
    const body = "diff --git a/foo.c b/foo.c\n@@ -1 +1 @@\n context\n \n+what is this?";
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
    const lines = ["Intro", "diff --git a/x b/x", "@@ -1 +1 @@", " ctx", "-old", "+new", "", "Prose"];
    expect(diffMask(lines)).toEqual([false, true, true, true, true, true, false, false]);
  });
});
