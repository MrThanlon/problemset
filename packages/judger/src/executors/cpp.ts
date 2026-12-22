import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { wrapCheckerSource } from "./checker-wrapper";
import { TOOLCHAIN_PATH } from "./runtime";

export class CppExecutor extends BaseExecutor {
  readonly language = "cpp" as const;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    const source = ctx.checker ? wrapCheckerSource("cpp", ctx.source) : ctx.source;
    // Source is fed to g++ via stdin (`-x c++ -`), nothing written to disk.
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/g++",
        "-x",
        "c++",
        "-O2",
        "-std=c++17",
        "-pipe",
        "-o",
        "main",
        "-",
      ],
      ["/usr"],
      [TOOLCHAIN_PATH],
      source,
    );
    if (!res.ok) return res;
    return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
  }
}
