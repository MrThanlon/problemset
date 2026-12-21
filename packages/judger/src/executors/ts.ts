import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runnerRoot, runnerScript } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { nodeRuntime } from "./runtime";

/**
 * TypeScript syntax check using Node's built-in type stripper
 * (`node:module.stripTypeScriptTypes`), executed inside the sandbox.
 */
const TS_CHECK_SCRIPT =
  'const m=require("node:module"),fs=require("fs");' +
  'try{m.stripTypeScriptTypes(fs.readFileSync("main.ts","utf8"));}' +
  "catch(e){console.error(e.message);process.exit(1);}";

export class TsExecutor extends BaseExecutor {
  readonly language = "ts" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    await writeFile(join(ctx.boxDir, "main.ts"), ctx.source);
    const { bin, dir } = nodeRuntime();
    const res = await this.runCommand(ctx, [bin, "--no-warnings", "-e", TS_CHECK_SCRIPT], [dir], []);
    if (!res.ok) return res;

    if (!ctx.wrap) {
      // Node 22 only enables TypeScript type stripping behind this flag;
      // running a `.ts` entry directly otherwise fails with an unknown
      // extension. The flag is a no-op on Node 23.6+ where it is the default.
      return {
        ok: true,
        program: {
          argv: [bin, "--no-warnings", "--experimental-strip-types", "main.ts"],
          dirs: [dir],
          env: [],
        },
      };
    }

    const script = runnerScript("ts");
    if (!existsSync(script)) {
      return { ok: false, message: `ts runner script not found at ${script}` };
    }
    const root = runnerRoot();
    return {
      ok: true,
      program: {
        argv: [bin, "--no-warnings", script, "main.ts", ctx.wrap.signature.name],
        dirs: [dir, root],
        env: [],
      },
    };
  }
}
