/**
 * Core domain types of the judger.
 *
 * The judger judges classic stdin/stdout problems:
 *   Task = submitted language + submitted code + problem
 *   Problem = testcase directory + time/memory limits + optional custom checker
 */

export type LanguageId = "c" | "cpp" | "js" | "ts" | "rust" | "python";

/**
 * A judging task: everything the judger needs to judge one submission.
 */
export interface Task {
  /** Language of the submitted code. */
  language: LanguageId;
  /** Submitted source code string (a complete stdin/stdout program). */
  code: string;
  /** Problem definition (testcase directory, limits, optional checker). */
  problem: Problem;
}

/**
 * Problem definition.
 *
 * Testcase directory contract (`testcaseDir`):
 *
 * - `<name>.in`  — raw stdin bytes fed to the program.
 * - `<name>.out` — expected stdout; **ignored when `checker` is provided**.
 *
 * Cases are ordered naturally by file name (1, 2, 10, ...).
 */
export interface Problem {
  /** Directory containing testcase files (absolute, or relative to `baseDir`). */
  testcaseDir: string;
  /** Time limit in seconds (whole-process CPU time). */
  timeLimit: number;
  /** Memory limit in MB, enforced for the whole process. */
  memoryLimit: number;
  /**
   * Optional custom checker. When omitted, outputs are compared against the
   * expected `.out` files using the fixed token checker.
   */
  checker?: Checker;
}

/**
 * Custom checker: a function written in a supported language, with entry name
 * fixed to `CHECKER_ENTRY_NAME` (`check`) and signature
 * `check(input: bytes, output: bytes) -> bool`.
 *
 * - `input` is the raw `.in` bytes.
 * - `output` is the program's raw stdout bytes.
 * - `true` means accepted (AC), `false` means wrong answer (WA); a checker
 *   that fails to produce a boolean, crashes or times out yields IE.
 *
 * Both parameters are passed as raw bytes without JSON or base64 encoding.
 * Per-language types:
 *
 * | language | checker signature |
 * |----------|-------------------|
 * | js / ts  | `function check(input, output)` — both `Uint8Array` |
 * | python   | `def check(input, output)` — both `bytes` |
 * | rust     | `fn check(input: &[u8], output: &[u8]) -> bool` |
 * | c        | `bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize)` — buffers are size + 1 bytes and NUL-terminated (raw bytes may still contain NUL) |
 * | cpp      | `bool check(const std::string &input, const std::string &output)` — may contain NUL |
 */
export interface Checker {
  language: LanguageId;
  /** Source code of the checker function implementation only. */
  code: string;
}

/** Entry point name of a custom checker function (same in all languages). */
export const CHECKER_ENTRY_NAME = "check";
