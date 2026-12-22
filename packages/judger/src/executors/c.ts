import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { wrapCheckerSource } from "./checker-wrapper";
import { TOOLCHAIN_PATH } from "./runtime";

export class CExecutor extends BaseExecutor {
  readonly language = "c" as const;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    const source = ctx.checker ? wrapCheckerSource("c", ctx.source) : ctx.source;
    // Source is fed to gcc via stdin (`-x c -`), nothing written to disk.
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/gcc",
        "-x",
        "c",
        "-O2",
        "-std=c17",
        "-pipe",
        "-o",
        "main",
        "-",
        "-lm",
      ],
      ["/usr"],
      [TOOLCHAIN_PATH],
      source,
    );
    if (!res.ok) return res;
    return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
  }
}
