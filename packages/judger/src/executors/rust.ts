import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { wrapCheckerSource } from "./checker-wrapper";
import { TOOLCHAIN_PATH } from "./runtime";

export class RustExecutor extends BaseExecutor {
  readonly language = "rust" as const;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    const source = ctx.checker ? wrapCheckerSource("rust", ctx.source) : ctx.source;
    // Source is fed to rustc via stdin (`-`), nothing written to disk.
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/rustc",
        "-O",
        "--edition=2021",
        "-C",
        "linker=/usr/bin/gcc",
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
