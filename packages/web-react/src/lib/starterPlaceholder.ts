const PLACEHOLDER_RE = /\[[^\[\]\n]{2,40}\]/g;

/**
 * Locate the first `[placeholder]` span (2–40 chars, single-line, excluding
 * markdown checkboxes `[ ]` and single-char `[x]`). Returns `[start, end]`
 * inclusive of brackets so typing/pasting replaces the entire token in one go.
 */
export function findStarterPlaceholderRange(text: string): readonly [number, number] | null {
  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    const inner = match[0].slice(1, -1);
    if (inner.trim().length >= 2) {
      return [match.index, match.index + match[0].length];
    }
  }
  return null;
}
