import { existsSync } from "node:fs";
import { join } from "node:path";
import { runnerBinary, runnerDir, runnerRoot, runnerVendorDir } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { buildCEntry } from "./glue";
import { TOOLCHAIN_PATH } from "./runtime";

export class CExecutor extends BaseExecutor {
  readonly language = "c" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (!ctx.wrap) {
      // Source is fed to gcc via stdin (`-x c -`), nothing is written to disk.
      const res = await this.runCommand(
        ctx,
        ["/usr/bin/gcc", "-x", "c", "-O2", "-std=c17", "-pipe", "-o", "main", "-", "-lm"],
        ["/usr"],
        [TOOLCHAIN_PATH],
        ctx.source,
      );
      if (!res.ok) return res;
      return { ok: true, program: { argv: ["./main"], dirs: [], env: [] } };
    }

    const binary = runnerBinary("c");
    if (!existsSync(binary)) {
      return {
        ok: false,
        message: `C runner binary not found at ${binary}; run "pnpm judger:runners" first`,
      };
    }

    let entrySource: string;
    try {
      entrySource = buildCEntry(ctx.wrap.signature, ctx.wrap.entry);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }

    const root = runnerRoot();
    const dir = runnerDir("c");
    const vendor = runnerVendorDir();

    // Entry + user code are compiled as one translation unit piped to gcc via stdin.
    const source = `${entrySource}\n${ctx.source}\n`;
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/gcc",
        "-x",
        "c",
        "-O2",
        "-std=c17",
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
        "-lm",
      ],
      ["/usr", root],
      [TOOLCHAIN_PATH],
      source,
    );
    if (!res.ok) return res;

    return { ok: true, program: { argv: [binary, "/box/libuser.so"], dirs: [root], env: [] } };
  }
}
