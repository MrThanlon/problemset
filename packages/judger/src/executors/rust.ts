import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runnerBinary, runnerDir, runnerRoot } from "../runner";
import { BaseExecutor, type PreprocessContext, type PreprocessResult } from "./base";
import { buildRustExport } from "./glue";
import { TOOLCHAIN_PATH } from "./runtime";

export class RustExecutor extends BaseExecutor {
  readonly language = "rust" as const;
  readonly supportsRunner = true;

  async preprocess(ctx: PreprocessContext): Promise<PreprocessResult> {
    if (!ctx.wrap) {
      // stdio: source is fed to rustc via stdin (`-`), nothing written to disk.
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

    const binary = runnerBinary("rust");
    if (!existsSync(binary)) {
      return {
        ok: false,
        message: `Rust runner binary not found at ${binary}; run "pnpm judger:runners" first`,
      };
    }

    let exportSource: string;
    try {
      exportSource = buildRustExport(
        ctx.wrap.signature,
        join(runnerDir("rust"), "value.rs"),
      );
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }

    // User code and the generated export live in the box; export.rs include!s
    // both the shared value.rs (from the read-only runner dir) and user.rs.
    await writeFile(join(ctx.boxDir, "user.rs"), ctx.source);
    await writeFile(join(ctx.boxDir, "export.rs"), exportSource);

    const root = runnerRoot();
    const res = await this.runCommand(
      ctx,
      [
        "/usr/bin/rustc",
        "--edition=2024",
        "--crate-type",
        "cdylib",
        "-C",
        "linker=/usr/bin/gcc",
        "-C",
        "panic=abort",
        "-o",
        "libuser.so",
        "export.rs",
      ],
      ["/usr", root],
      [TOOLCHAIN_PATH],
    );
    if (!res.ok) return res;

    return {
      ok: true,
      program: { argv: [binary, "/box/libuser.so"], dirs: [root], env: [] },
    };
  }
}
