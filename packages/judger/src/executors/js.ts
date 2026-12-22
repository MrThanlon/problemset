import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { wrapCheckerSource } from "./checker-wrapper";
import { nodeRuntime } from "./runtime";

export class JsExecutor extends BaseExecutor {
  readonly language = "js" as const;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    const source = ctx.checker ? wrapCheckerSource("js", ctx.source) : ctx.source;
    await writeFile(join(ctx.boxDir, "main.js"), source);
    const { bin, dir } = nodeRuntime();
    const res = await this.runCommand(ctx, [bin, "--check", "main.js"], [dir], []);
    if (!res.ok) return res;
    return { ok: true, program: { argv: [bin, "main.js"], dirs: [dir], env: [] } };
  }
}
