import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { compareJson, compareTokens } from "./checker";
import {
  getExecutor,
  type BaseExecutor,
  type ExecuteLimits,
  type ExecuteResult,
  type PreparedProgram,
  type PreprocessLimits,
  type WrapSpec,
} from "./executors/index";
import { IsolateSandbox } from "./isolate";
import { loadTestcases, type Testcase } from "./testcases";
import {
  CHECKER_ENTRY_NAME,
  type FunctionSignature,
  type Problem,
  type Task,
} from "./types";

export type Verdict = "AC" | "WA" | "TLE" | "MLE" | "RE" | "CE" | "IE";

export interface TestcaseResult {
  index: number;
  verdict: Verdict;
  /** Seconds: whole-process CPU time (stdio) or function call time (function). */
  time: number;
  /** MB: peak memory of the whole process. */
  memory: number;
  /** Program output (stdio: stdout; function: JSON string of the return value). */
  output: string;
  /** Raw stdout of the sandboxed run (function problems only). */
  stdout?: string;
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
/** Sandbox time multiplier for function mode (isolate is given 2x the limit). */
const FUNCTION_TIME_FACTOR = 2;
const CHECKER_SIGNATURE: FunctionSignature = {
  name: CHECKER_ENTRY_NAME,
  params: [{ type: "string" }, { type: "string" }],
  returnType: "bool",
};

interface RunOutcome {
  /** Set when the run itself failed (TLE / MLE / RE); otherwise the checker decides. */
  verdict?: Verdict;
  time: number;
  memory: number;
  output: string;
  stdout?: string;
  stderr?: string;
  message?: string;
}

function computeRunLimits(problem: Problem): ExecuteLimits {
  if (problem.kind === "function") {
    // Give the sandbox 2x the time limit: the runner's prelude (serialization /
    // startup) is subtracted from the elapsed time, and if the remaining
    // function time still exceeds timeLimit, judge returns TLE.
    const time = problem.timeLimit * FUNCTION_TIME_FACTOR;
    return {
      time,
      wallTime: time,
      memory: problem.memoryLimit,
      processes: EXECUTE_PROCESSES,
    };
  }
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

/** File inside the sandbox box where the runner writes the raw JSON result. */
const RESULT_FILE = "__judger_result__";

/**
 * Split runner stdout into the `START <microseconds>` prelude marker and the
 * remaining user stdout. The runner prints `START` before user code runs;
 * everything else on stdout belongs to user code.
 */
function splitStartLine(stdout: string): {
  preludeUs: number | null;
  userStdout: string;
} {
  const lines = stdout.split("\n");
  let preludeUs: number | null = null;
  const rest: string[] = [];
  for (const line of lines) {
    if (preludeUs === null) {
      const trimmed = line.trim();
      if (trimmed.startsWith("START ")) {
        const value = Number(trimmed.slice("START ".length).trim());
        if (Number.isFinite(value) && value >= 0) {
          preludeUs = value;
          continue;
        }
      }
    }
    rest.push(line);
  }
  return { preludeUs, userStdout: rest.join("\n") };
}

async function readResultFile(
  boxDir: string,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const raw = await readFile(join(boxDir, RESULT_FILE), "utf8");
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function analyzeRun(
  problem: Problem,
  exec: ExecuteResult,
  resultFile: { ok: true; value: unknown } | { ok: false },
): RunOutcome {
  const meta = exec.meta;
  const memory = memoryMB(meta);
  const rawTime = Number(meta.time ?? meta["time-wall"] ?? "0");
  const time = Number.isFinite(rawTime) ? rawTime : 0;
  const { preludeUs, userStdout } = splitStartLine(exec.stdout);
  // Function problems report only the user's own stdout (the runner's START
  // line is stripped); stdio problems already expose stdout as `output`.
  const stdoutField =
    problem.kind === "function" ? { stdout: userStdout } : {};

  if (meta["cg-oom-killed"] === "1") {
    return {
      verdict: "MLE",
      time,
      memory,
      output: exec.stdout,
      ...stdoutField,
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
      ...stdoutField,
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
      ...stdoutField,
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
      ...stdoutField,
      stderr: exec.stderr,
      message: meta.message ?? `exit code ${exec.exitCode}`,
    };
  }

  if (problem.kind === "stdio") {
    return { time, memory, output: exec.stdout, stderr: exec.stderr };
  }

  // Function mode: runner prints only `START <microseconds>` on stdout and
  // writes the raw result JSON to RESULT_FILE. Function time = sandbox elapsed
  // - prelude (runner startup -> just before the user function runs).
  if (preludeUs === null || !resultFile.ok) {
    return {
      verdict: "RE",
      time,
      memory,
      output: exec.stdout,
      ...stdoutField,
      stderr: exec.stderr,
      message: "invalid runner output",
    };
  }
  const output = JSON.stringify(resultFile.value);
  const funcTime = Math.max(0, exec.elapsed - preludeUs / 1e6);
  if (funcTime > problem.timeLimit) {
    return {
      verdict: "TLE",
      time: funcTime,
      memory,
      output,
      ...stdoutField,
      stderr: exec.stderr,
      message: `function time ${funcTime.toFixed(3)}s exceeds limit ${problem.timeLimit}s`,
    };
  }
  return { time: funcTime, memory, output, ...stdoutField, stderr: exec.stderr };
}

interface CheckerRuntime {
  executor: BaseExecutor;
  sandbox: IsolateSandbox;
  program: PreparedProgram;
}

async function evaluateChecker(
  problem: Problem,
  testcase: Testcase,
  output: string,
  runtime: CheckerRuntime | null,
): Promise<{ verdict: Verdict; message?: string }> {
  if (!runtime) {
    if (testcase.expected === undefined) {
      return {
        verdict: "IE",
        message: "missing expected output for fixed checker",
      };
    }
    const ok =
      problem.kind === "function"
        ? compareJson(output, testcase.expected)
        : compareTokens(output, testcase.expected);
    return { verdict: ok ? "AC" : "WA" };
  }

  const stdin = JSON.stringify([testcase.input, output]);
  await rm(join(runtime.sandbox.boxDir, RESULT_FILE), { force: true }).catch(
    () => undefined,
  );
  let res: ExecuteResult;
  try {
    res = await runtime.executor.execute(
      {
        sandbox: runtime.sandbox,
        boxDir: runtime.sandbox.boxDir,
        program: runtime.program,
      },
      stdin,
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
  const resultFile = await readResultFile(runtime.sandbox.boxDir);
  if (!resultFile.ok || typeof resultFile.value !== "boolean") {
    return { verdict: "IE", message: "checker did not return a boolean" };
  }
  return { verdict: resultFile.value ? "AC" : "WA" };
}

/**
 * Judge a submission task: preprocess (compile / wrap / syntax check) inside
 * the sandbox, run every testcase inside the sandbox, then apply the fixed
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
  if (problem.kind === "function" && !executor.supportsRunner) {
    return {
      verdict: "IE",
      time: 0,
      memory: 0,
      testcases: [],
      message: `function runner for "${task.language}" is not implemented yet`,
    };
  }
  if (
    problem.checker &&
    !getExecutor(problem.checker.language).supportsRunner
  ) {
    return {
      verdict: "IE",
      time: 0,
      memory: 0,
      testcases: [],
      message: `checker runner for "${problem.checker.language}" is not implemented yet`,
    };
  }
  const sandbox = new IsolateSandbox({ boxId, cgroups: true });
  let checkerSandbox: IsolateSandbox | null = null;
  let checkerExecutor: BaseExecutor | null = null;
  let checkerProgram: PreparedProgram | null = null;

  try {
    await sandbox.init();

    // Phase 1: preprocess the submission inside the sandbox.
    const wrap: WrapSpec | undefined =
      problem.kind === "function" ? { signature: problem.function } : undefined;
    const prepared = await executor.preprocess({
      sandbox,
      boxDir: sandbox.boxDir,
      source: task.code,
      wrap,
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
      });
      await checkerSandbox.init();
      const checkerPrepared = await checkerExecutor.preprocess({
        sandbox: checkerSandbox,
        boxDir: checkerSandbox.boxDir,
        source: problem.checker.code,
        wrap: { signature: CHECKER_SIGNATURE },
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
        if (problem.kind === "function") {
          await rm(join(sandbox.boxDir, RESULT_FILE), { force: true }).catch(
            () => undefined,
          );
        }
        const exec = await executor.execute(
          { sandbox, boxDir: sandbox.boxDir, program },
          testcase.input,
          limits,
        );
        const resultFile =
          problem.kind === "function"
            ? await readResultFile(sandbox.boxDir)
            : ({ ok: false } as const);
        const outcome = analyzeRun(problem, exec, resultFile);
        let verdict: Verdict = outcome.verdict ?? "AC";
        let message = outcome.message;
        if (!outcome.verdict) {
          const checked = await evaluateChecker(
            problem,
            testcase,
            outcome.output,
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
          ...(outcome.stdout !== undefined ? { stdout: outcome.stdout } : {}),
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
