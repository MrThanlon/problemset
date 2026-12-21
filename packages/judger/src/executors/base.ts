import type { IsolateSandbox } from "../isolate";
import type { FunctionSignature, LanguageId } from "../types";

/** When set, `source` is a function implementation that is loaded by a runner. */
export interface WrapSpec {
  /** Signature of the function to load; `signature.name` is the entry the runner calls. */
  signature: FunctionSignature;
}

export interface PreprocessLimits {
  /** CPU seconds. */
  time: number;
  /** Wall seconds. */
  wallTime: number;
  /** MB. */
  memory: number;
  processes: number;
}

export interface PreprocessContext {
  sandbox: IsolateSandbox;
  boxDir: string;
  source: string;
  /** Present for function problems and custom checkers. */
  wrap?: WrapSpec;
  limits: PreprocessLimits;
}

/** What the execute phase needs to run inside the sandbox. */
export interface PreparedProgram {
  argv: string[];
  /** Extra isolate `--dir=...` rules needed for execution. */
  dirs: string[];
  /** Extra isolate `--env=...` options needed for execution. */
  env: string[];
}

export interface PreprocessResult {
  ok: boolean;
  program?: PreparedProgram;
  message?: string;
}

export interface ExecuteLimits {
  /** CPU seconds (isolate --time). */
  time: number;
  /** Wall seconds (isolate --wall-time). */
  wallTime: number;
  /** MB (converted to isolate --cg-mem KB). */
  memory: number;
  processes: number;
}

export interface ExecuteContext {
  sandbox: IsolateSandbox;
  boxDir: string;
  program: PreparedProgram;
}

export interface ExecuteResult {
  exitCode: number | null;
  isolateExitCode: number | null;
  stdout: string;
  stderr: string;
  meta: Record<string, string>;
  isolateStderr: string;
  /** Wall-clock duration in seconds of the sandboxed run (spawn -> close). */
  elapsed: number;
}

/**
 * Language executor abstraction: two phases, both executed inside the isolate
 * sandbox.
 *
 * 1. preprocess — write the source (and generated entry / runner glue) into
 *    the box and run compile / syntax-check commands inside the sandbox.
 * 2. execute    — run the prepared program (or runner + user library) inside
 *    the sandbox with stdin and resource limits.
 */
export abstract class BaseExecutor {
  abstract readonly language: LanguageId;

  /** Whether a function-mode / checker runner is implemented for this language. */
  readonly supportsRunner: boolean = false;

  abstract preprocess(ctx: PreprocessContext): Promise<PreprocessResult>;

  async execute(ctx: ExecuteContext, stdin: string, limits: ExecuteLimits): Promise<ExecuteResult> {
    const res = await ctx.sandbox.run({
      argv: ctx.program.argv,
      stdin,
      time: limits.time,
      wallTime: limits.wallTime,
      memory: limits.memory * 1024,
      processes: limits.processes,
      dirs: ctx.program.dirs,
      env: ctx.program.env,
    });
    return {
      exitCode: res.exitCode,
      isolateExitCode: res.isolateExitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      meta: res.meta,
      isolateStderr: res.isolateStderr,
      elapsed: res.elapsed,
    };
  }

  /** Run a preprocess command inside the sandbox and report success/failure. */
  protected async runCommand(
    ctx: PreprocessContext,
    argv: string[],
    dirs: string[],
    env: string[],
    stdin?: string,
  ): Promise<{ ok: boolean; message?: string }> {
    const res = await ctx.sandbox.run({
      argv,
      stdin,
      time: ctx.limits.time,
      wallTime: ctx.limits.wallTime,
      memory: ctx.limits.memory * 1024,
      processes: ctx.limits.processes,
      dirs,
      env,
    });
    const ok = res.exitCode === 0 && !res.meta.status;
    if (ok) return { ok: true };
    const details = [res.stderr.trim(), res.isolateStderr.trim()].filter(Boolean).join("\n");
    return { ok: false, message: details || "preprocessing failed" };
  }
}
