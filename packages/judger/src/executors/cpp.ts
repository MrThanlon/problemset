import { existsSync } from "node:fs";
import { join } from "node:path";
import { runnerBinary, runnerDir, runnerRoot } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { TOOLCHAIN_PATH } from "./runtime";

export class CppExecutor extends BaseExecutor {
  readonly language = "cpp" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (!ctx.wrap) {
      // Source is fed to g++ via stdin (`-x c++ -`), nothing is written to disk.
      const res = await this.runCommand(
        ctx,
        ["/usr/bin/g++", "-x", "c++", "-O2", "-std=c++17", "-pipe", "-o", "main", "-"],
        ["/usr"],
        [TOOLCHAIN_PATH],
        ctx.source,
      );
      if (!res.ok) return res;
      return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
    }

    const binary = runnerBinary("cpp");
    if (!existsSync(binary)) {
      return {
        ok: false,
        message: `C++ runner binary not found at ${binary}; run "pnpm judger:runners" first`,
      };
    }

    // User source is compiled as a single translation unit into a shared
    // library. The runner discovers the function symbol from the ELF table
    // and calls it via libffi; no generated entry or JSON glue is compiled
    // into the user library.
    const root = runnerRoot();
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/g++",
        "-x",
        "c++",
        "-O2",
        "-std=c++17",
        "-pipe",
        "-shared",
        "-fPIC",
        "-include",
        join(runnerDir("cpp"), "user_prelude.h"),
        "-o",
        "libuser.so",
        "-",
      ],
      ["/usr", root],
      [TOOLCHAIN_PATH],
      ctx.source,
    );
    if (!res.ok) return res;

    return {
      ok: true,
      program: {
        argv: [binary, "/box/libuser.so", JSON.stringify(ctx.wrap.signature)],
        dirs: [root],
        env: [],
      },
    };
  }
}
