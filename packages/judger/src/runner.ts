import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LanguageId } from "./types";

function findRunnerRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Source layout: src/runner.ts  -> src/executors/runner
  // Dist layout:   dist/index.js  -> dist/executors/runner
  // Both resolve via `<here>/executors/runner`.
  const candidates = [
    join(here, "executors", "runner"),
    // Fallbacks when bundled at a different depth.
    join(here, "..", "executors", "runner"),
    join(here, "..", "..", "executors", "runner"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Cannot locate the judger runner directory");
}

/** Absolute path of the executor runner root directory (`src/executors/runner`). */
export function runnerRoot(): string {
  return findRunnerRoot();
}

/** Directory of a language runner (`src/executors/runner/<language>`). */
export function runnerDir(language: LanguageId): string {
  return join(runnerRoot(), language);
}

/** Shared vendor directory (`src/executors/runner/vendor`). */
export function runnerVendorDir(): string {
  return join(runnerRoot(), "vendor");
}

/** Script entry of a js/ts/python runner. */
export function runnerScript(language: "js" | "ts" | "python"): string {
  return join(runnerDir(language), language === "python" ? "runner.py" : "runner.js");
}

/** Compiled binary of a c/cpp/rust runner. */
export function runnerBinary(language: "c" | "cpp" | "rust"): string {
  return join(runnerDir(language), "runner");
}
