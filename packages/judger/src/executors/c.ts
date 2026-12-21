import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureExecutable, runnerDir, runnerRoot } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { TOOLCHAIN_PATH } from "./runtime";

/** The libffi runner lives in the rust runner directory (shared implementation). */
function ffiRunner(): string {
  return ensureExecutable(join(runnerRoot(), "rust", "ffi-runner"));
}

export class CExecutor extends BaseExecutor {
  readonly language = "c" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (!ctx.wrap) {
      // Source is fed to gcc via stdin (`-x c -`), nothing is written to disk.
      const res = await this.runCommand(
        ctx,
        ["/usr/bin/gcc", "-x", "c", "-O2", "-std=c17", "-pipe", "-o", "main", "-", "-lm"],
        ["/usr"],
        [TOOLCHAIN_PATH],
        ctx.source,
      );
      if (!res.ok) return res;
      return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
    }

    const binary = ffiRunner();
    if (!existsSync(binary)) {
      return {
        ok: false,
        message: `C libffi runner binary not found at ${binary}; run "pnpm judger:runners" first`,
      };
    }

    // User source is compiled as a single translation unit into a shared
    // library. No generated entry, no glue, no JSON parsing in the .so: the
    // runner parses JSON and calls the user's native function through libffi.
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/gcc",
        "-x",
        "c",
        "-O2",
        "-std=c17",
        "-pipe",
        "-shared",
        "-fPIC",
        "-include",
        join(runnerDir("c"), "user_prelude.h"),
        "-o",
        "libuser.so",
        "-",
        "-lm",
      ],
      ["/usr", runnerRoot()],
      [TOOLCHAIN_PATH],
      ctx.source,
    );
    if (!res.ok) return res;

    return {
      ok: true,
      program: {
        argv: [binary, "/box/libuser.so", JSON.stringify(ctx.wrap.signature)],
        dirs: [runnerRoot()],
        env: [],
      },
    };
  }
}
