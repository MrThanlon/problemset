import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { wrapCheckerSource } from "./checker-wrapper";
import { pythonBinary, TOOLCHAIN_PATH } from "./runtime";

export class PythonExecutor extends BaseExecutor {
  readonly language = "python" as const;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    const source = ctx.checker ? wrapCheckerSource("python", ctx.source) : ctx.source;
    await writeFile(join(ctx.boxDir, "main.py"), source);
    const res = await this.runCommand(
      ctx,
      [pythonBinary(), "-m", "py_compile", "main.py"],
      ["/usr"],
      [TOOLCHAIN_PATH],
    );
    if (!res.ok) return res;
    return {
      ok: true,
      program: {
        argv: [pythonBinary(), "main.py"],
        dirs: ["/usr"],
        env: [TOOLCHAIN_PATH],
      },
    };
  }
}
