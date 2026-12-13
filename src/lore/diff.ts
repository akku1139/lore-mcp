/**
 * Where a unified diff starts, and which lines belong to one. One definition, used by both the
 * status scan (diffMask, which must not read verdicts out of a patch) and the thread body
 * (stripDiff, which omits a diff the caller did not ask for) — they used to disagree, so a diff
 * without its `diff --git` header was hidden from the status scan but still shipped in the body.
 */

/**
 * A real unified-diff hunk header: "@@ -<old start>[,<old count>] +<new start>[,<new count>] @@",
 * optionally followed by the function name. Prose such as "@@ special syntax" is not a hunk header,
 * and treating it as one made stripDiff drop the rest of the message.
 */
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

export function isHunkHeader(line: string): boolean {
  return HUNK_HEADER.test(line);
}

/** A diff starts at the git header, at a hunk header, or at the "--- a/" / "+++ b/" pair. */
export function isDiffStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return false;
  if (/^diff --git /.test(line)) return true;
  if (isHunkHeader(line)) return true;
  return /^--- /.test(line) && /^\+\+\+ /.test(lines[index + 1] ?? "");
}

/** A line that can only be part of a diff: hunk header, context line, addition, removal, "\ No newline". */
const DIFF_BODY_LINE = /^( |\+|-|\\|@@ |diff |index |new file mode|deleted file mode|old mode|new mode|similarity index|rename (from|to) )/;

/**
 * Which lines sit inside a diff block. A block starts at isDiffStart(). Inside a block every line is
 * part of the diff: a context line is a single space (" "), so it does not end the block. A truly
 * empty line ends it, and so does any line that is not a diff line (prose after the diff).
 */
export function diffMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inBlock = false;
  for (const [index, line] of lines.entries()) {
    if (!inBlock) {
      inBlock = isDiffStart(lines, index);
      mask.push(inBlock);
      continue;
    }
    if (line === "") {
      inBlock = false;
      mask.push(false);
      continue;
    }
    if (DIFF_BODY_LINE.test(line)) {
      mask.push(true);
      continue;
    }
    inBlock = false;
    mask.push(false);
  }
  return mask;
}
