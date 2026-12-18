import { existsSync } from "node:fs";
import { join } from "node:path";
import { runnerBinary, runnerDir, runnerRoot, runnerVendorDir } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { buildCppEntry } from "./glue";
import { TOOLCHAIN_PATH } from "./runtime";

export class CppExecutor extends BaseExecutor {
  readonly language = "cpp" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (!ctx.wrap) {
      // Source is fed to g++ via stdin (`-x c++ -`), nothing is written to disk.
      const res = await this.runCommand(
        ctx,
        ["/usr/bin/g++", "-x", "c++", "-O2", "-std=c++17", "-pipe", "-o", "main", "-"],
        ["/usr"],
        [TOOLCHAIN_PATH],
        ctx.source,
      );
      if (!res.ok) return res;
      return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
    }

    const binary = runnerBinary("cpp");
    if (!existsSync(binary)) {
      return {
        ok: false,
        message: `C++ runner binary not found at ${binary}; run "pnpm judger:runners" first`,
      };
    }

    const root = runnerRoot();
    const dir = runnerDir("cpp");
    const vendor = runnerVendorDir();
    const entrySource = buildCppEntry(ctx.wrap.signature, ctx.wrap.entry);

    // Entry + user code are compiled as one translation unit piped to g++ via stdin.
    const source = `${entrySource}\n${ctx.source}\n`;
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/g++",
        "-x",
        "c++",
        "-O2",
        "-std=c++17",
        "-shared",
        "-fPIC",
        "-include",
        join(dir, "user_prelude.h"),
        "-I",
        dir,
        "-I",
        join(vendor, "cJSON"),
        "-o",
        "libuser.so",
        "-",
        "-x",
        "none",
        join(vendor, "cJSON", "libcJSON.a"),
      ],
      ["/usr", root],
      [TOOLCHAIN_PATH],
      source,
    );
    if (!res.ok) return res;

    return { ok: true, program: { argv: [binary, "/box/libuser.so"], dirs: [root], env: [] } };
  }
}
