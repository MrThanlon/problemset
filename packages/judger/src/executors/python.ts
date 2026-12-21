import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runnerRoot, runnerScript } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { pythonBinary, TOOLCHAIN_PATH } from "./runtime";

export class PythonExecutor extends BaseExecutor {
  readonly language = "python" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    await writeFile(join(ctx.boxDir, "main.py"), ctx.source);

    if (!ctx.wrap) {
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

    const script = runnerScript("python");
    if (!existsSync(script)) {
      return { ok: false, message: `python runner script not found at ${script}` };
    }

    // Compile the user's function implementation to bytecode. The runner loads
    // `user.pyc` with SourcelessFileLoader instead of executing a source string.
    const res = await this.runCommand(
      ctx,
      [
        pythonBinary(),
        "-c",
        "import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)",
        "main.py",
        "user.pyc",
      ],
      ["/usr"],
      [TOOLCHAIN_PATH],
    );
    if (!res.ok) return res;

    const root = runnerRoot();
    return {
      ok: true,
      program: {
        argv: [pythonBinary(), script, "/box/user.pyc", ctx.wrap.signature.name],
        dirs: ["/usr", root],
        env: [TOOLCHAIN_PATH],
      },
    };
  }
}
