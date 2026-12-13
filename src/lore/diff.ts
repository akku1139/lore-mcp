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
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function isHunkHeader(line: string): boolean {
  return HUNK_HEADER.test(line);
}

/** A diff starts at the git header, at a hunk header, or at the "--- a/" / "+++ b/" pair. */
export function isDiffStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return false;
  if (line.startsWith("diff --git ")) return true;
  if (isHunkHeader(line)) return true;
  return /^--- /.test(line) && /^\+\+\+ /.test(lines[index + 1] ?? "");
}

/**
 * Lines that can only belong to a diff outside a hunk body: the git header, the file headers, and
 * the metadata git writes between them. A bullet ("- Please add error handling.") is not one.
 */
const DIFF_HEADER_LINE = /^(diff --git |index |new file mode |deleted file mode |old mode |new mode |similarity index |rename (from|to) |--- |\+\+\+ |Binary files )/;

/**
 * A line that looks like a diff body line. Only used before the first hunk header: a fragment with
 * no counts to trust (a pasted diff whose hunk header was lost) is kept whole rather than read as
 * prose. Once a hunk has declared its length, its counts decide and this stops applying.
 */
const DIFF_BODY_LINE = /^( |\+|-|\\|@@ |index |new file mode|deleted file mode|old mode|new mode|similarity index|rename (from|to) )/;

/** Lines the hunk header says are still to come. */
interface HunkCounts {
  oldLeft: number;
  newLeft: number;
}

function hunkCountsOf(header: string): HunkCounts {
  const match = HUNK_HEADER.exec(header);
  return {
    // "1" means one line: a count is only written when it differs from one.
    oldLeft: match?.[2] === undefined ? 1 : Number(match[2]),
    newLeft: match?.[4] === undefined ? 1 : Number(match[4])
  };
}

/**
 * A hunk body is exactly as long as its header says, which is what tells a removed line from prose
 * that happens to start with "-" or "+": once the counts are used up, the next line is not the diff.
 * A truly empty line inside a hunk is a context line whose single space was stripped on the way.
 */
function consumeHunkLine(line: string, counts: HunkCounts): boolean {
  if (line.startsWith("\\")) return true; // "\ No newline at end of file"
  if (line === "" || line.startsWith(" ")) {
    if (counts.oldLeft <= 0 || counts.newLeft <= 0) return false;
    counts.oldLeft -= 1;
    counts.newLeft -= 1;
    return true;
  }
  if (line.startsWith("-")) {
    if (counts.oldLeft <= 0) return false;
    counts.oldLeft -= 1;
    return true;
  }
  if (line.startsWith("+")) {
    if (counts.newLeft <= 0) return false;
    counts.newLeft -= 1;
    return true;
  }
  return false;
}

/**
 * Which lines sit inside a diff block. A block starts at isDiffStart(); between hunks only header
 * lines continue it; inside a hunk the header's line counts decide, so a reviewer's bullet written
 * directly under a hunk stays prose. A truly empty line outside a hunk ends the block.
 */
export function diffMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inBlock = false;
  let hunk: HunkCounts | null = null;
  let sawHunk = false;

  for (const [index, line] of lines.entries()) {
    if (!inBlock) {
      inBlock = isDiffStart(lines, index);
      mask.push(inBlock);
      if (inBlock) {
        sawHunk = isHunkHeader(line);
        hunk = sawHunk ? hunkCountsOf(line) : null;
      }
      continue;
    }

    if (hunk) {
      if (!consumeHunkLine(line, hunk)) {
        inBlock = false;
        hunk = null;
        mask.push(false);
        continue;
      }
      mask.push(true);
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) hunk = null; // the next line decides
      continue;
    }

    // In the block but not in a hunk body: another hunk header, or the file's own headers.
    if (isHunkHeader(line)) {
      hunk = hunkCountsOf(line);
      sawHunk = true;
      mask.push(true);
      continue;
    }
    if (line === "") {
      inBlock = false;
      mask.push(false);
      continue;
    }
    if (DIFF_HEADER_LINE.test(line) || line.startsWith("\\") || (!sawHunk && DIFF_BODY_LINE.test(line))) {
      mask.push(true);
      continue;
    }
    inBlock = false;
    mask.push(false);
  }
  return mask;
}
