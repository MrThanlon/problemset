import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { TOOLCHAIN_PATH } from "./runtime";

export class RustExecutor extends BaseExecutor {
  readonly language = "rust" as const;
  readonly supportsRunner = false;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (ctx.wrap) {
      return { ok: false, message: "rust runner is not implemented yet (TBD)" };
    }
    // Source is fed to rustc via stdin (`-`), nothing is written to disk.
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
      ctx.source,
    );
    if (!res.ok) return res;
    return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
  }
}
