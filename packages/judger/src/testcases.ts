import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Problem } from "./types";

/** A testcase after loading from the testcase directory. */
export interface Testcase {
  /** Raw stdin bytes (binary-safe). */
  input: Buffer;
  /** Expected stdout; present only for the fixed checker (absent for custom checkers). */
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
 * - `*.in` input files + matching `*.out` expected outputs.
 * - `*.out` is ignored when `problem.checker` is provided; `.in` is always
 *   read as raw bytes so binary testcases are preserved.
 * - Without a custom checker, `.out` is read as UTF-8 text for the fixed
 *   token comparison.
 *
 * @param baseDir Directory used to resolve a relative `problem.testcaseDir`
 *                (default: `process.cwd()`).
 */
export async function loadTestcases(
  problem: Problem,
  baseDir: string = process.cwd(),
): Promise<Testcase[]> {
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
    const input = await readBytes(
      join(dir, `${name}.in`),
      "testcase input",
    );
    let expected: string | undefined;
    if (needExpected) {
      expected = await readText(
        join(dir, `${name}.out`),
        `testcase expected output for "${name}"`,
      );
    }
    testcases.push({ input, expected });
  }
  return testcases;
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    throw new TestcaseError(
      `Cannot read testcase directory "${dir}": ${(err as Error).message}`,
    );
  }
}

async function readText(path: string, label: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    throw new TestcaseError(
      `Cannot read ${label} "${path}": ${(err as Error).message}`,
    );
  }
}

async function readBytes(path: string, label: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (err) {
    throw new TestcaseError(
      `Cannot read ${label} "${path}": ${(err as Error).message}`,
    );
  }
}
