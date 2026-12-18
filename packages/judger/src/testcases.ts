import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FunctionProblem, Problem } from "./types";
import { describeValueType, validateValue } from "./valueType";

/** A testcase after loading from the testcase directory. */
export interface Testcase {
  /** stdio: raw stdin; function: JSON array of positional arguments. */
  input: string;
  /** Present only for the fixed checker (absent for custom checkers). */
  expected?: string;
}

export class TestcaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestcaseError";
  }
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function naturalSort(a: string, b: string): number {
  return collator.compare(a, b);
}

/**
 * Load testcases of a problem from `problem.testcaseDir`.
 *
 * Contract:
 * - `kind: "stdio"`: `*.in` input files + matching `*.out` expected outputs;
 *   `*.out` is ignored when `problem.checker` is provided.
 * - `kind: "function"`: `*.json` files `{ "args": [...], "expected": ... }`;
 *   `expected` is ignored when `problem.checker` is provided. `args` are
 *   strictly validated against `function.params` (and `expected` against
 *   `function.returnType`), including homogeneous-element checks for arrays.
 *
 * @param baseDir Directory used to resolve a relative `problem.testcaseDir`
 *                (default: `process.cwd()`).
 */
export async function loadTestcases(problem: Problem, baseDir: string = process.cwd()): Promise<Testcase[]> {
  return problem.kind === "stdio"
    ? loadStdioTestcases(problem, baseDir)
    : loadFunctionTestcases(problem, baseDir);
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    throw new TestcaseError(`Cannot read testcase directory "${dir}": ${(err as Error).message}`);
  }
}

async function readText(path: string, label: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    throw new TestcaseError(`Cannot read ${label} "${path}": ${(err as Error).message}`);
  }
}

async function loadStdioTestcases(problem: Problem, baseDir: string): Promise<Testcase[]> {
  const dir = resolve(baseDir, problem.testcaseDir);
  const entries = await listDir(dir);
  const names = entries
    .filter((file) => file.endsWith(".in"))
    .map((file) => file.slice(0, -3))
    .sort(naturalSort);

  if (names.length === 0) {
    throw new TestcaseError(`No *.in testcase files found in "${dir}"`);
  }

  const needExpected = !problem.checker;
  const testcases: Testcase[] = [];
  for (const name of names) {
    const input = await readText(join(dir, `${name}.in`), "testcase input");
    let expected: string | undefined;
    if (needExpected) {
      expected = await readText(join(dir, `${name}.out`), `testcase expected output for "${name}"`);
    }
    testcases.push({ input, expected });
  }
  return testcases;
}

async function loadFunctionTestcases(problem: FunctionProblem, baseDir: string): Promise<Testcase[]> {
  const dir = resolve(baseDir, problem.testcaseDir);
  const entries = await listDir(dir);
  const files = entries.filter((file) => file.endsWith(".json")).sort(naturalSort);

  if (files.length === 0) {
    throw new TestcaseError(`No *.json testcase files found in "${dir}"`);
  }

  const needExpected = !problem.checker;
  const params = problem.function.params;
  const returnType = problem.function.returnType;
  const testcases: Testcase[] = [];

  for (const file of files) {
    const raw = await readText(join(dir, file), "testcase file");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new TestcaseError(`Invalid JSON in testcase "${file}": ${(err as Error).message}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TestcaseError(`Testcase "${file}" must be a JSON object with "args"`);
    }
    const record = parsed as Record<string, unknown>;

    if (!("args" in record)) {
      throw new TestcaseError(`Testcase "${file}" is missing "args"`);
    }
    const args = record.args;
    if (!Array.isArray(args)) {
      throw new TestcaseError(
        `Testcase "${file}": "args" must be a JSON array of positional arguments`,
      );
    }
    if (args.length !== params.length) {
      throw new TestcaseError(
        `Testcase "${file}": "args" has ${args.length} element(s), expected ${params.length}`,
      );
    }
    for (let i = 0; i < args.length; i++) {
      const param = params[i]!;
      const err = validateValue(args[i], param.type);
      if (err !== null) {
        throw new TestcaseError(
          `Testcase "${file}": args[${i}] does not match ${describeValueType(param.type)} (${err})`,
        );
      }
    }

    let expected: string | undefined;
    if (needExpected) {
      if (!("expected" in record)) {
        throw new TestcaseError(`Testcase "${file}" is missing "expected" (required by the fixed checker)`);
      }
      const err = validateValue(record.expected, returnType);
      if (err !== null) {
        throw new TestcaseError(
          `Testcase "${file}": "expected" does not match ${describeValueType(returnType)} (${err})`,
        );
      }
      expected = JSON.stringify(record.expected);
    }

    testcases.push({
      input: JSON.stringify(args),
      expected,
    });
  }
  return testcases;
}
