/** Fixed output comparison helpers. */

function tokenize(text: string): string[] {
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Whitespace-insensitive token comparison. */
export function compareTokens(actual: string, expected: string): boolean {
  const a = tokenize(actual);
  const b = tokenize(expected);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
