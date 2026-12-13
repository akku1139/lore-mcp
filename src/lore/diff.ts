/**
 * Where a unified diff starts. One definition, used by both the status scan (diffMask, which must
 * not read verdicts out of a patch) and the thread body (stripDiff, which omits a diff the caller
 * did not ask for) — they used to disagree, so a diff without its `diff --git` header was hidden
 * from the status scan but still shipped in the body.
 *
 * A diff starts at the git header, at a hunk header, or at the "--- a/..." / "+++ b/..." pair that
 * precedes the hunks when the git header is absent.
 */
export function isDiffStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return false;
  if (/^diff --git /.test(line)) return true;
  if (/^@@ /.test(line)) return true;
  return /^--- /.test(line) && /^\+\+\+ /.test(lines[index + 1] ?? "");
}
