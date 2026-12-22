import type { IsolateSandbox } from "../isolate";
import type { LanguageId } from "../types";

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
  /** When true, `source` is a custom checker function and is wrapped into a standalone program. */
  checker?: boolean;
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
  /** Program stdout decoded as UTF-8 (lossy for non-UTF-8 bytes). */
  stdout: string;
  /** Raw program stdout bytes (binary-safe, used by custom checkers). */
  stdoutBytes: Buffer;
  stderr: string;
  meta: Record<string, string>;
  isolateStderr: string;
}

/**
 * Language executor abstraction: two phases, both executed inside the isolate
 * sandbox.
 *
 * 1. preprocess — write the source into the box and run compile / syntax-check
 *    commands inside the sandbox. For custom checkers the source is wrapped
 *    with a generated main first.
 * 2. execute    — run the prepared program inside the sandbox with stdin and
 *    resource limits.
 */
export abstract class BaseExecutor {
  abstract readonly language: LanguageId;

  abstract preprocess(ctx: PreprocessContext): Promise<PreprocessResult>;

  async execute(
    ctx: ExecuteContext,
    stdin: string | Buffer,
    limits: ExecuteLimits,
  ): Promise<ExecuteResult> {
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
      stdoutBytes: res.stdoutBytes,
      stderr: res.stderr,
      meta: res.meta,
      isolateStderr: res.isolateStderr,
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
    const details = [res.stderr.trim(), res.isolateStderr.trim()]
      .filter(Boolean)
      .join("\n");
    return { ok: false, message: details || "preprocessing failed" };
  }
}
