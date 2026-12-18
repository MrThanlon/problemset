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
  FUNCTION_ENTRY_NAME,
  type FunctionSignature,
  type Problem,
  type Task,
} from "./types";

export type Verdict = "AC" | "WA" | "TLE" | "MLE" | "RE" | "CE" | "IE";

export interface TestcaseResult {
  index: number;
  verdict: Verdict;
  /** Seconds: whole-program CPU time (stdio) or function call time (function). */
  time: number;
  /** MB: peak memory of the whole process. */
  memory: number;
  /** Program output (stdio: stdout; function: JSON string of the return value). */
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
/** Extra CPU seconds granted to isolate in function mode for JSON/runner overhead. */
const FUNCTION_TIME_GRACE = 1;
const CHECKER_SIGNATURE: FunctionSignature = {
  params: [{ type: "string" }, { type: "string" }],
  returnType: "bool",
};

interface RunOutcome {
  /** Set when the run itself failed (TLE / MLE / RE); otherwise the checker decides. */
  verdict?: Verdict;
  time: number;
  memory: number;
  output: string;
  stderr?: string;
  message?: string;
}

function computeRunLimits(problem: Problem): ExecuteLimits {
  if (problem.kind === "function") {
    const time = problem.timeLimit + FUNCTION_TIME_GRACE;
    return {
      time,
      wallTime: time * 2 + 1,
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

function parseEnvelope(
  stdout: string,
): { result: unknown; time: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.time !== "number" || !Number.isFinite(obj.time)) return null;
  if (!("result" in obj)) return null;
  return { result: obj.result, time: obj.time };
}

function analyzeRun(problem: Problem, exec: ExecuteResult): RunOutcome {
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
      stderr: exec.stderr,
      message: meta.message ?? `exit code ${exec.exitCode}`,
    };
  }

  if (problem.kind === "stdio") {
    return { time, memory, output: exec.stdout, stderr: exec.stderr };
  }

  // Function mode: runner prints {"result": ..., "time": seconds}.
  const envelope = parseEnvelope(exec.stdout);
  if (!envelope) {
    return {
      verdict: "RE",
      time,
      memory,
      output: exec.stdout,
      stderr: exec.stderr,
      message: "invalid runner output",
    };
  }
  const output = JSON.stringify(envelope.result);
  if (envelope.time > problem.timeLimit) {
    return {
      verdict: "TLE",
      time: envelope.time,
      memory,
      output,
      stderr: exec.stderr,
      message: `function time ${envelope.time.toFixed(3)}s exceeds limit ${problem.timeLimit}s`,
    };
  }
  return { time: envelope.time, memory, output, stderr: exec.stderr };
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
  const envelope = parseEnvelope(res.stdout);
  if (!envelope || typeof envelope.result !== "boolean") {
    return { verdict: "IE", message: "checker did not return a boolean" };
  }
  return { verdict: envelope.result ? "AC" : "WA" };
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
      problem.kind === "function"
        ? { signature: problem.function, entry: FUNCTION_ENTRY_NAME }
        : undefined;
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
        wrap: { signature: CHECKER_SIGNATURE, entry: CHECKER_ENTRY_NAME },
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
        const outcome = analyzeRun(problem, exec);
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
