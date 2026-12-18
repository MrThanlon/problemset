import type { ValueType } from "./types";

/** Human-readable type string, e.g. `int[][]`. */
export function describeValueType(type: ValueType): string {
  return typeof type === "string" ? type : `${describeValueType(type.element)}[]`;
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Strictly validate a JSON value against a `ValueType`.
 *
 * Arrays are homogeneous: every element must match the declared `element`
 * type, so mixed-type arrays (e.g. `[1, "2"]` for `int[]`) are rejected.
 *
 * Returns an error description (with element index path), or `null` if valid.
 */
export function validateValue(value: unknown, type: ValueType): string | null {
  if (typeof type === "string") {
    switch (type) {
      case "int":
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return `expected int, got ${describeValue(value)}`;
        }
        if (value < -2147483648 || value > 2147483647) {
          return `int out of 32-bit range: ${value}`;
        }
        return null;
      case "long":
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return `expected long, got ${describeValue(value)}`;
        }
        if (Math.abs(value) > 9223372036854775807) {
          return `long out of 64-bit range: ${value}`;
        }
        return null;
      case "double":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return `expected double, got ${describeValue(value)}`;
        }
        return null;
      case "bool":
        if (typeof value !== "boolean") {
          return `expected bool, got ${describeValue(value)}`;
        }
        return null;
      case "string":
        if (typeof value !== "string") {
          return `expected string, got ${describeValue(value)}`;
        }
        return null;
    }
  }

  if (!Array.isArray(value)) {
    return `expected ${describeValueType(type)}, got ${describeValue(value)}`;
  }
  for (let i = 0; i < value.length; i++) {
    const err = validateValue(value[i], type.element);
    if (err !== null) {
      return `[${i}]: ${err}`;
    }
  }
  return null;
}
