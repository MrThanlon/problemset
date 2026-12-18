/** Fixed output comparison helpers. */

function tokenize(text: string): string[] {
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Whitespace-insensitive token comparison (used for stdio problems). */
export function compareTokens(actual: string, expected: string): boolean {
  const a = tokenize(actual);
  const b = tokenize(expected);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Deep JSON equality (used for function problems). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    for (const key of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!jsonEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/** Parse both sides as JSON and compare deeply; invalid JSON means not equal. */
export function compareJson(actual: string, expected: string): boolean {
  let a: unknown;
  let b: unknown;
  try {
    a = JSON.parse(actual);
    b = JSON.parse(expected);
  } catch {
    return false;
  }
  return jsonEqual(a, b);
}
