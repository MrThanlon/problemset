import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { pythonBinary, TOOLCHAIN_PATH } from "./runtime";

export class PythonExecutor extends BaseExecutor {
  readonly language = "python" as const;
  readonly supportsRunner = false;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (ctx.wrap) {
      return { ok: false, message: "python runner is not implemented yet (TBD)" };
    }
    await writeFile(join(ctx.boxDir, "main.py"), ctx.source);
    const res = await this.runCommand(
      ctx,
      [pythonBinary(), "-m", "py_compile", "main.py"],
      ["/usr"],
      [TOOLCHAIN_PATH],
    );
    if (!res.ok) return res;
    return {
      ok: true,
      program: { argv: [pythonBinary(), "main.py"], dirs: ["/usr"], env: [TOOLCHAIN_PATH] },
    };
  }
}
