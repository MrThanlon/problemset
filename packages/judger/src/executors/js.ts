import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runnerRoot, runnerScript } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { nodeRuntime } from "./runtime";

export class JsExecutor extends BaseExecutor {
  readonly language = "js" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    await writeFile(join(ctx.boxDir, "main.js"), ctx.source);
    const { bin, dir } = nodeRuntime();
    const res = await this.runCommand(ctx, [bin, "--check", "main.js"], [dir], []);
    if (!res.ok) return res;

    if (!ctx.wrap) {
      return { ok: true, program: { argv: [bin, "main.js"], dirs: [dir], env: [] } };
    }

    const script = runnerScript("js");
    if (!existsSync(script)) {
      return { ok: false, message: `js runner script not found at ${script}` };
    }
    const root = runnerRoot();
    return {
      ok: true,
      program: {
        argv: [bin, script, "main.js", ctx.wrap.signature.name],
        dirs: [dir, root],
        env: [],
      },
    };
  }
}
