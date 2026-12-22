import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareTokens } from "./checker";
import {
  CHECKER_INPUT_FILE,
  CHECKER_OUTPUT_FILE,
  CHECKER_RESULT_FILE,
} from "./executors/checker-wrapper";
import {
  getExecutor,
  type BaseExecutor,
  type ExecuteLimits,
  type ExecuteResult,
  type PreparedProgram,
  type PreprocessLimits,
} from "./executors/index";
import { IsolateSandbox } from "./isolate";
import { loadTestcases, type Testcase } from "./testcases";
import type { Problem, Task } from "./types";

export type Verdict = "AC" | "WA" | "TLE" | "MLE" | "RE" | "CE" | "IE";

export interface TestcaseResult {
  index: number;
  verdict: Verdict;
  /** Seconds: whole-process CPU time. */
  time: number;
  /** MB: peak memory of the whole process. */
  memory: number;
  /** Program stdout decoded as UTF-8 (lossy for non-UTF-8 bytes). */
  output: string;
  stderr?: string;
  message?: string;
}

export interface JudgeResult {
  /** AC only when every testcase is AC. */
  verdict: Verdict;
  /** Maximum time over all executed testcases (seconds). */
  time: number;
  /** Maximum memory over all executed testcases (MB). */
  memory: number;
  testcases: TestcaseResult[];
  message?: string;
}

export interface JudgeOptions {
  /** Directory used to resolve a relative `problem.testcaseDir` (default: `process.cwd()`). */
  baseDir?: string;
  /** Sandbox box id used for the submission (default: 0). */
  boxId?: number;
  /** Sandbox box id used for the custom checker (default: boxId + 1). */
  checkerBoxId?: number;
  /**
   * Path to (or name of) the isolate binary. Defaults to the
   * `JUDGER_ISOLATE_BIN` environment variable, then `isolate` from PATH.
   */
  isolateBin?: string;
  /** Stop at the first non-AC testcase (default: false: run all testcases). */
  stopOnFirstFailure?: boolean;
}

const PREPROCESS_LIMITS: PreprocessLimits = {
  time: 10,
  wallTime: 30,
  memory: 1024,
  processes: 64,
};
const CHECKER_LIMITS: ExecuteLimits = {
  time: 5,
  wallTime: 10,
  memory: 256,
  processes: 64,
};
const EXECUTE_PROCESSES = 64;

interface RunOutcome {
  /** Set when the run itself failed (TLE / MLE / RE); otherwise the checker decides. */
  verdict?: Verdict;
  time: number;
  memory: number;
  output: string;
  /** Raw stdout bytes: passed to the custom checker as `output`. */
  stdoutBytes: Buffer;
  stderr?: string;
  message?: string;
}

function computeRunLimits(problem: Problem): ExecuteLimits {
  return {
    time: problem.timeLimit,
    wallTime: Math.max(problem.timeLimit * 2, problem.timeLimit + 1),
    memory: problem.memoryLimit,
    processes: EXECUTE_PROCESSES,
  };
}

function memoryMB(meta: Record<string, string>): number {
  const kb = Number(meta["cg-mem"] ?? meta["max-rss"] ?? "0");
  if (!Number.isFinite(kb) || kb <= 0) return 0;
  return Math.round((kb / 1024) * 1000) / 1000;
}

function analyzeRun(exec: ExecuteResult): RunOutcome {
  const meta = exec.meta;
  const memory = memoryMB(meta);
  const rawTime = Number(meta.time ?? meta["time-wall"] ?? "0");
  const time = Number.isFinite(rawTime) ? rawTime : 0;

  if (meta["cg-oom-killed"] === "1") {
    return {
      verdict: "MLE",
      time,
      memory,
      output: exec.stdout,
      stdoutBytes: exec.stdoutBytes,
      stderr: exec.stderr,
      message: "memory limit exceeded",
    };
  }
  if (meta.status === "TO") {
    return {
      verdict: "TLE",
      time,
      memory,
      output: exec.stdout,
      stdoutBytes: exec.stdoutBytes,
      stderr: exec.stderr,
      message: meta.message ?? "time limit exceeded",
    };
  }
  if (meta.status === "SG") {
    return {
      verdict: "RE",
      time,
      memory,
      output: exec.stdout,
      stdoutBytes: exec.stdoutBytes,
      stderr: exec.stderr,
      message: meta.message ?? "killed by signal",
    };
  }
  if (exec.exitCode !== 0) {
    return {
      verdict: "RE",
      time,
      memory,
      output: exec.stdout,
      stdoutBytes: exec.stdoutBytes,
      stderr: exec.stderr,
      message: meta.message ?? `exit code ${exec.exitCode}`,
    };
  }

  return {
    time,
    memory,
    output: exec.stdout,
    stdoutBytes: exec.stdoutBytes,
    stderr: exec.stderr,
  };
}

interface CheckerRuntime {
  executor: BaseExecutor;
  sandbox: IsolateSandbox;
  program: PreparedProgram;
}

async function evaluateChecker(
  testcase: Testcase,
  outcome: RunOutcome,
  runtime: CheckerRuntime | null,
): Promise<{ verdict: Verdict; message?: string }> {
  if (!runtime) {
    if (testcase.expected === undefined) {
      return {
        verdict: "IE",
        message: "missing expected output for fixed checker",
      };
    }
    return { verdict: compareTokens(outcome.output, testcase.expected) ? "AC" : "WA" };
  }

  // Raw-byte transport (no JSON / base64): the wrapped checker program reads
  // both blobs from files in its box and writes a single result byte.
  const boxDir = runtime.sandbox.boxDir;
  await writeFile(join(boxDir, CHECKER_INPUT_FILE), testcase.input);
  await writeFile(join(boxDir, CHECKER_OUTPUT_FILE), outcome.stdoutBytes);
  await rm(join(boxDir, CHECKER_RESULT_FILE), { force: true }).catch(
    () => undefined,
  );

  let res: ExecuteResult;
  try {
    res = await runtime.executor.execute(
      {
        sandbox: runtime.sandbox,
        boxDir,
        program: runtime.program,
      },
      Buffer.alloc(0),
      CHECKER_LIMITS,
    );
  } catch (err) {
    return {
      verdict: "IE",
      message: `checker execution failed: ${(err as Error).message}`,
    };
  }

  if (res.meta["cg-oom-killed"] === "1") {
    return { verdict: "IE", message: "checker memory limit exceeded" };
  }
  if (res.meta.status === "TO") {
    return { verdict: "IE", message: "checker timed out" };
  }
  if (res.exitCode !== 0) {
    return {
      verdict: "IE",
      message: `checker failed: ${res.stderr.trim() || res.meta.message || "runtime error"}`,
    };
  }

  let result: Buffer;
  try {
    result = await readFile(join(boxDir, CHECKER_RESULT_FILE));
  } catch {
    return { verdict: "IE", message: "checker did not return a boolean" };
  }
  if (result.length !== 1 || (result[0] !== 0 && result[0] !== 1)) {
    return { verdict: "IE", message: "checker did not return a boolean" };
  }
  return { verdict: result[0] === 1 ? "AC" : "WA" };
}

/**
 * Judge a submission task: preprocess (compile / syntax check) inside the
 * sandbox, run every testcase inside the sandbox, then apply the fixed
 * checker or the custom checker function.
 */
export async function judge(
  task: Task,
  options: JudgeOptions = {},
): Promise<JudgeResult> {
  const { problem } = task;
  const baseDir = options.baseDir ?? process.cwd();
  const testcases = await loadTestcases(problem, baseDir);

  const boxId = options.boxId ?? 0;
  const executor = getExecutor(task.language);
  const sandbox = new IsolateSandbox({ boxId, cgroups: true, bin: options.isolateBin });
  let checkerSandbox: IsolateSandbox | null = null;
  let checkerExecutor: BaseExecutor | null = null;
  let checkerProgram: PreparedProgram | null = null;

  try {
    await sandbox.init();

    // Phase 1: preprocess the submission inside the sandbox.
    const prepared = await executor.preprocess({
      sandbox,
      boxDir: sandbox.boxDir,
      source: task.code,
      limits: PREPROCESS_LIMITS,
    });
    if (!prepared.ok || !prepared.program) {
      return {
        verdict: "CE",
        time: 0,
        memory: 0,
        testcases: [],
        message: prepared.message ?? "preprocessing failed",
      };
    }
    const program = prepared.program;

    // Phase 1 for the custom checker (if any).
    if (problem.checker) {
      checkerExecutor = getExecutor(problem.checker.language);
      checkerSandbox = new IsolateSandbox({
        boxId: options.checkerBoxId ?? boxId + 1,
        cgroups: true,
        bin: options.isolateBin,
      });
      await checkerSandbox.init();
      const checkerPrepared = await checkerExecutor.preprocess({
        sandbox: checkerSandbox,
        boxDir: checkerSandbox.boxDir,
        source: problem.checker.code,
        checker: true,
        limits: PREPROCESS_LIMITS,
      });
      if (!checkerPrepared.ok || !checkerPrepared.program) {
        return {
          verdict: "IE",
          time: 0,
          memory: 0,
          testcases: [],
          message: `checker error: ${checkerPrepared.message ?? "preprocessing failed"}`,
        };
      }
      checkerProgram = checkerPrepared.program;
    }

    const checkerRuntime: CheckerRuntime | null =
      checkerExecutor && checkerSandbox && checkerProgram
        ? {
            executor: checkerExecutor,
            sandbox: checkerSandbox,
            program: checkerProgram,
          }
        : null;

    const limits = computeRunLimits(problem);
    const results: TestcaseResult[] = [];
    let overall: Verdict = "AC";
    let maxTime = 0;
    let maxMemory = 0;

    for (let i = 0; i < testcases.length; i++) {
      const testcase = testcases[i]!;
      let result: TestcaseResult;
      try {
        const exec = await executor.execute(
          { sandbox, boxDir: sandbox.boxDir, program },
          testcase.input,
          limits,
        );
        const outcome = analyzeRun(exec);
        let verdict: Verdict = outcome.verdict ?? "AC";
        let message = outcome.message;
        if (!outcome.verdict) {
          const checked = await evaluateChecker(
            testcase,
            outcome,
            checkerRuntime,
          );
          verdict = checked.verdict;
          if (checked.message) {
            message = message
              ? `${message}; ${checked.message}`
              : checked.message;
          }
        }
        result = {
          index: i,
          verdict,
          time: outcome.time,
          memory: outcome.memory,
          output: outcome.output,
          ...(outcome.stderr ? { stderr: outcome.stderr } : {}),
          ...(message ? { message } : {}),
        };
      } catch (err) {
        result = {
          index: i,
          verdict: "IE",
          time: 0,
          memory: 0,
          output: "",
          message: `judge error: ${(err as Error).message}`,
        };
      }

      results.push(result);
      maxTime = Math.max(maxTime, result.time);
      maxMemory = Math.max(maxMemory, result.memory);
      if (result.verdict !== "AC" && overall === "AC") overall = result.verdict;
      if (options.stopOnFirstFailure && result.verdict !== "AC") break;
    }

    return {
      verdict: overall,
      time: maxTime,
      memory: maxMemory,
      testcases: results,
    };
  } finally {
    await sandbox.cleanup().catch(() => undefined);
    if (checkerSandbox) await checkerSandbox.cleanup().catch(() => undefined);
  }
}
