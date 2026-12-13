/**
 * Where a diff starts, and which lines belong to one. One definition, used by both the status scan
 * (diffMask, which must not read verdicts out of a patch) and the thread body (stripDiff, which
 * omits a diff the caller did not ask for) — they used to disagree, so a diff without its
 * `diff --git` header was hidden from the status scan but still shipped in the body.
 *
 * Formats covered (git-diff / git-format-patch):
 * - the git header: "diff --git", and the merge headers "diff --cc" / "diff --combined"
 * - file headers and extended headers: index, modes, similarity/dissimilarity, rename/copy
 * - unified hunks "@@ -a[,b] +c[,d] @@", bounded by the line counts the header declares
 * - combined hunks "@@@ -a[,b] -c[,d] +e[,f] @@@", whose lines carry one column per parent
 * - binary patches: "GIT binary patch" + "literal N" / "delta N" + N payload lines
 */

/**
 * A real unified-diff hunk header: "@@ -<old start>[,<old count>] +<new start>[,<new count>] @@",
 * optionally followed by the function name. Prose such as "@@ special syntax" is not a hunk header,
 * and treating it as one made stripDiff drop the rest of the message.
 */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The @@run and the ranges of a combined (merge) hunk header. */
const COMBINED_HUNK_SHAPE = /^(@{3,}) (.+?) \1(?: |$)/;

/** "literal N" / "delta N": how many base85 lines follow a binary patch header. */
const BINARY_SIZE = /^(?:literal|delta) (\d+)$/;

export function isHunkHeader(line: string): boolean {
  if (!line.startsWith("@@")) return false;
  return HUNK_HEADER.test(line) || combinedCountsOf(line) !== null;
}

/**
 * The ranges a combined hunk declares: one "-start[,count]" per parent, then "+start[,count]".
 * A null return means the line only looks like a hunk header (the ranges do not parse), so it is
 * treated as prose rather than swallowing whatever follows.
 */
function combinedCountsOf(header: string): CombinedCounts | null {
  const shape = COMBINED_HUNK_SHAPE.exec(header);
  if (!shape) return null;
  const oldLeft: number[] = [];
  let newLeft = 0;
  for (const token of shape[2]!.split(" ")) {
    const range = /^([-+])(\d+)(?:,(\d+))?$/.exec(token);
    if (!range) return null;
    const count = range[3] === undefined ? 1 : Number(range[3]);
    if (range[1] === "-") oldLeft.push(count);
    else newLeft = count;
  }
  return oldLeft.length > 0 && newLeft >= 0 ? { oldLeft, newLeft } : null;
}

/** Remaining lines per parent (old side) and in the result (new side). */
interface CombinedCounts {
  oldLeft: number[];
  newLeft: number;
}

/** A diff starts at a git / merge header, at a hunk header, or at the "--- a/" / "+++ b/" pair. */
export function isDiffStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return false;
  if (/^diff --(?:git|cc|combined) /.test(line)) return true;
  if (isHunkHeader(line)) return true;
  return /^--- /.test(line) && /^\+\+\+ /.test(lines[index + 1] ?? "");
}

/**
 * Lines that can only belong to a diff outside a hunk body: the git header, the file headers, the
 * extended headers git writes between them, and the binary patch headers. A bullet
 * ("- Please add error handling.") is not one.
 */
const DIFF_HEADER_LINE = new RegExp(
  "^(" +
    [
      "diff --git ",
      "diff --cc ",
      "diff --combined ",
      "index ",
      "new file mode ",
      "deleted file mode ",
      "old mode ",
      "new mode ",
      "similarity index ",
      "dissimilarity index ",
      "rename from ",
      "rename to ",
      "copy from ",
      "copy to ",
      "--- ",
      "\\+\\+\\+ ",
      "Binary files ",
      "GIT binary patch"
    ].join("|") +
    ")"
);

/**
 * A line that looks like a diff body line. Only used before the first hunk header: a fragment with
 * no counts to trust (a pasted diff whose hunk header was lost) is kept whole rather than read as
 * prose. Once a hunk has declared its length, its counts decide and this stops applying.
 */
const DIFF_BODY_LINE = /^( |\+|-|\\|@@ |index |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename (from|to) |copy (from|to) )/;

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
 * Consume one line of a combined hunk. Every line carries one column per parent: "-" means the
 * parent had the line and the result does not, "+" means the parent did not have it and the result
 * does, " " means unchanged. The column counts decide where the hunk ends, which is what separates
 * a removed line ("- " under a two-parent diff) from a reviewer's bullet with the same prefix.
 */
function consumeCombinedLine(line: string, counts: CombinedCounts): boolean {
  if (line.startsWith("\\")) return true;
  const parents = counts.oldLeft.length;
  if (line.length < parents) return false;
  let inResult = false;
  for (let i = 0; i < parents; i += 1) {
    const column = line[i];
    if (column === " ") {
      counts.oldLeft[i]! -= 1;
      inResult = true;
    } else if (column === "-") {
      counts.oldLeft[i]! -= 1;
    } else if (column === "+") {
      inResult = true;
    } else {
      return false;
    }
    if (counts.oldLeft[i]! < 0) return false;
  }
  if (inResult) {
    counts.newLeft -= 1;
    if (counts.newLeft < 0) return false;
  }
  return true;
}

type BinaryState = "size" | { left: number } | null;

/**
 * Which lines sit inside a diff block.
 *
 * A block starts at isDiffStart(). Inside a block the sub-format decides how far it reaches: a
 * unified hunk by its declared line counts, a combined hunk by its per-parent prefix, a binary
 * payload by its declared line count. Between those, only header lines continue the block. A truly
 * empty line outside a hunk ends it, so prose written under a patch stays prose.
 */
export function diffMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inBlock = false;
  let hunk: HunkCounts | null = null;
  let combined: CombinedCounts | null = null;
  let binary: BinaryState = null;
  let sawHunk = false;
  let sawBinary = false;

  const endBlock = (): void => {
    inBlock = false;
    hunk = null;
    combined = null;
    binary = null;
  };

  for (const [index, line] of lines.entries()) {
    if (!inBlock) {
      inBlock = isDiffStart(lines, index);
      mask.push(inBlock);
      if (inBlock) {
        sawHunk = false;
        sawBinary = false;
        hunk = null;
        combined = null;
        binary = null;
        const combinedAtStart = line.startsWith("@@@") ? combinedCountsOf(line) : null;
        if (HUNK_HEADER.test(line)) {
          sawHunk = true;
          hunk = hunkCountsOf(line);
        } else if (combinedAtStart) {
          sawHunk = true;
          combined = combinedAtStart;
        }
      }
      continue;
    }

    // Binary payload: exactly as many base85 lines as the header declared.
    if (binary !== null) {
      if (binary === "size") {
        const size = BINARY_SIZE.exec(line);
        if (!size) {
          endBlock();
          mask.push(false);
          continue;
        }
        binary = Number(size[1]) > 0 ? { left: Number(size[1]) } : null;
        mask.push(true);
        continue;
      }
      mask.push(true);
      if (line !== "") {
        binary.left -= 1;
        if (binary.left <= 0) binary = null;
      }
      continue;
    }

    // Unified hunk: consume the counts the header declared.
    if (hunk) {
      if (!consumeHunkLine(line, hunk)) {
        endBlock();
        mask.push(false);
        continue;
      }
      mask.push(true);
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) hunk = null; // the next line decides
      continue;
    }

    // Combined hunk: one column per parent, consumed against the declared ranges.
    if (combined) {
      if (!consumeCombinedLine(line, combined)) {
        endBlock();
        mask.push(false);
        continue;
      }
      mask.push(true);
      if (combined.newLeft <= 0 && combined.oldLeft.every((n) => n <= 0)) combined = null;
      continue;
    }

    // In the block but not in a hunk body: another hunk, a binary patch, or a header line.
    if (HUNK_HEADER.test(line)) {
      sawHunk = true;
      hunk = hunkCountsOf(line);
      mask.push(true);
      continue;
    }
    const nextCombined = line.startsWith("@@@") ? combinedCountsOf(line) : null;
    if (nextCombined) {
      sawHunk = true;
      combined = nextCombined;
      mask.push(true);
      continue;
    }
    if (line.startsWith("GIT binary patch")) {
      sawBinary = true;
      binary = "size";
      mask.push(true);
      continue;
    }
    if (sawBinary && BINARY_SIZE.test(line)) {
      const count = Number(BINARY_SIZE.exec(line)?.[1] ?? 0);
      binary = count > 0 ? { left: count } : null;
      mask.push(true);
      continue;
    }
    if (line === "") {
      endBlock();
      mask.push(false);
      continue;
    }
    if (DIFF_HEADER_LINE.test(line) || line.startsWith("\\") || (!sawHunk && DIFF_BODY_LINE.test(line))) {
      mask.push(true);
      continue;
    }
    endBlock();
    mask.push(false);
  }
  return mask;
}
