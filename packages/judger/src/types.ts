/**
 * Core domain types of the judger.
 *
 * Top-down: the judger only cares about what a judging *task* looks like:
 *   Task = submitted language + submitted code + problem
 *   Problem = kind (stdio | function) + testcase directory + time/memory limits
 *             + optional custom checker
 */

export type LanguageId = "c" | "cpp" | "js" | "ts" | "rust" | "python";

/**
 * A judging task: everything the judger needs to judge one submission.
 */
export interface Task {
  /** Language of the submitted code. */
  language: LanguageId;
  /** Submitted source code string. */
  code: string;
  /** Problem definition (kind, testcase directory, limits, optional checker). */
  problem: Problem;
}

/**
 * Problem definition.
 *
 * Testcase directory contract (`testcaseDir`):
 *
 * - `kind: "stdio"`:
 *   - `<name>.in`  — input fed to stdin.
 *   - `<name>.out` — expected stdout; **ignored when `checker` is provided**.
 * - `kind: "function"`:
 *   - `<name>.json` — `{ "args": [<arg0>, <arg1>, ...], "expected": <json> }`,
 *     where `args` are the positional arguments for `solve(...)` and
 *     `expected` is the expected return value; **`expected` is ignored when
 *     `checker` is provided**.
 *
 * Cases are ordered naturally by file name (1, 2, 10, ...).
 */
export type Problem = StdioProblem | FunctionProblem;

interface BaseProblem {
  /** Directory containing testcase files (absolute, or relative to `baseDir`). */
  testcaseDir: string;
  /** Time limit in seconds: whole-process CPU time for stdio; function call time for function. */
  timeLimit: number;
  /** Memory limit in MB, enforced for the whole process. */
  memoryLimit: number;
  /**
   * Optional custom checker. When omitted, outputs are compared against the
   * expected outputs (`.out` / `expected`) using the fixed checker.
   */
  checker?: Checker;
}

/** Classic stdin -> stdout problem. */
export interface StdioProblem extends BaseProblem {
  kind: "stdio";
}

/**
 * Function-implementation problem: the submitted code contains only the
 * function implementation named by `function.name`; the judger loads it with
 * a per-language runner that converts JSON input into native values, calls the
 * function, and prints the JSON result.
 */
export interface FunctionProblem extends BaseProblem {
  kind: "function";
  /** Signature of the function to implement: name, positional parameters and return type. */
  function: FunctionSignature;
}

/**
 * Custom checker: a function written in a supported language, whose name is
 * given by `CHECKER_SIGNATURE.name` (`check`), with the fixed signature
 * `(input: string, output: string) -> bool`.
 *
 * - `true` means accepted (AC), `false` means wrong answer (WA).
 * - stdio: `input` is the raw stdin, `output` is the program stdout.
 * - function: `input` is the testcase JSON string, `output` is the JSON string
 *   of the return value.
 */
export interface Checker {
  language: LanguageId;
  /** Source code of the checker function implementation only. */
  code: string;
}

/** Default entry point name of a user function (used by sample code / docs). */
export const FUNCTION_ENTRY_NAME = "solve";

/** Entry point name of a custom checker function (same in all languages). */
export const CHECKER_ENTRY_NAME = "check";

/** Signature of the function the user has to implement in function mode. */
export interface FunctionSignature {
  /** Name of the function the submission must implement (e.g. `solve`). */
  name: string;
  /** Positional parameters, in call order. */
  params: FunctionParam[];
  returnType: ValueType;
}

export interface FunctionParam {
  /** Parameter type. Parameters are positional: their order defines the arguments. */
  type: ValueType;
}

/** Canonical scalar types used in function signatures. */
export type ScalarType = "int" | "long" | "double" | "bool" | "string";

/**
 * Recursive canonical value type supporting arrays of arbitrary dimension.
 *
 * - A scalar is one of the `ScalarType` strings.
 * - An array is `{ type: "array", element: ValueType }`; use `arrayOf(...)`
 *   to build one (it can be nested to any depth).
 * - Arrays are **homogeneous**: every element must match the single `element`
 *   type (mixed-type arrays are invalid and rejected by validation).
 *
 * Language-specific mappings:
 *
 * | canonical  | C                  | C++                | Rust         | JS / TS  | Python |
 * |------------|--------------------|--------------------|--------------|----------|--------|
 * | int        | int                | int                | i32          | number   | int    |
 * | long       | long long          | long long          | i64          | number   | int    |
 * | double     | double             | double             | f64          | number   | float  |
 * | bool       | bool               | bool               | bool         | boolean  | bool   |
 * | string     | const char*        | std::string        | String       | string   | str    |
 * | T[]        | T* + int size (*)  | std::vector<T>     | Vec<T>       | T[]      | list   |
 *
 * (*) In C, every array parameter `<name>` of type `T[]` expands to
 *     `T* <name>, int <name>Size` in the function signature, and an array
 *     return type `T[]` adds a trailing `int* returnSize` parameter. Nested
 *     arrays are not supported in C.
 */
export type ValueType = ScalarType | { readonly type: "array"; readonly element: ValueType };

/** Build an array value type of the given element type (nestable). */
export function arrayOf(element: ValueType): ValueType {
  return { type: "array", element };
}

/** Type guard: whether a value type is an array type. */
export function isArrayType(
  type: ValueType,
): type is { readonly type: "array"; readonly element: ValueType } {
  return typeof type !== "string";
}
