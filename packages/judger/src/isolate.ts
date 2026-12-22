import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Make sure a shipped binary carries an executable bit. Tarballs packed on
 * Windows lose file modes (everything becomes 0644), so fix it on first use.
 * Best effort: if chmod fails, spawning will surface the real error.
 */
function ensureExecutable(path: string): string {
  try {
    const mode = statSync(path).mode;
    if ((mode & 0o111) === 0) chmodSync(path, mode | 0o755);
  } catch {
    // ignore
  }
  return path;
}

/** Host path of the isolate binary bundled in this package (`bin/isolate`). */
export function bundledIsolatePath(): string {
  return fileURLToPath(new URL("../bin/isolate", import.meta.url));
}

/**
 * Resolve which isolate binary to use:
 *   1. explicit `options.bin`
 *   2. `JUDGER_ISOLATE_BIN` environment variable
 *   3. bundled `bin/isolate`, when we run as root or the binary is setuid
 *   4. `isolate` from PATH (the setuid copy installed by setup-isolate.sh)
 */
function defaultIsolateBin(): string {
  const override = process.env.JUDGER_ISOLATE_BIN;
  if (override) return override;
  const bundled = bundledIsolatePath();
  if (existsSync(bundled)) {
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    let isSetuid = false;
    try {
      isSetuid = (statSync(bundled).mode & 0o4000) !== 0;
    } catch {
      isSetuid = false;
    }
    if (isRoot || isSetuid) return ensureExecutable(bundled);
  }
  return "isolate";
}

export interface IsolateOptions {
  /** Path to the isolate binary (default: `isolate` from PATH). */
  bin?: string;
  /** Sandbox id in [0, num_boxes) (default: 0). */
  boxId?: number;
  /** Enable control-group accounting and limits (default: true). */
  cgroups?: boolean;
}

export interface RunOptions {
  /** Command and arguments executed inside the sandbox. */
  argv: string[];
  /** stdin content fed to the program. */
  stdin?: string | Buffer;
  /** CPU time limit in seconds (`--time`). */
  time?: number;
  /** Wall-clock limit in seconds (`--wall-time`). */
  wallTime?: number;
  /** Memory limit in KB (`--cg-mem` with cgroups, otherwise `--mem`). */
  memory?: number;
  /** Max number of processes (`--processes`, requires cgroups). */
  processes?: number;
  /** Extra `--env=VAR` / `--env=VAR=VALUE` options. */
  env?: string[];
  /** Extra `--dir=...` rules. */
  dirs?: string[];
  /** Raw extra isolate options inserted before the command. */
  extraArgs?: string[];
}

export interface RunResult {
  /** Program exit code reported in meta (null if killed by a signal). */
  exitCode: number | null;
  /** Exit code of the isolate process itself. */
  isolateExitCode: number | null;
  /** Program stdout decoded as UTF-8 (lossy for non-UTF-8 bytes). */
  stdout: string;
  /** Raw program stdout bytes (binary-safe, used by custom checkers). */
  stdoutBytes: Buffer;
  stderr: string;
  /** Parsed isolate meta file. */
  meta: Record<string, string>;
  /** Diagnostics emitted by isolate itself. */
  isolateStderr: string;
}

export class IsolateError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number | null = null,
    public readonly stderr = "",
  ) {
    super(message);
    this.name = "IsolateError";
  }
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const STDOUT_FILE = "__judger_stdout__";
const STDERR_FILE = "__judger_stderr__";

/** Thin wrapper around the ioi/isolate CLI (Linux amd64, setuid root). */
export class IsolateSandbox {
  readonly bin: string;
  readonly boxId: number;
  readonly cgroups: boolean;
  private boxPath: string | null = null;

  constructor(options: IsolateOptions = {}) {
    this.bin = options.bin ?? defaultIsolateBin();
    this.boxId = options.boxId ?? 0;
    this.cgroups = options.cgroups ?? true;
  }

  /** Host path of the box directory (exposed as /box inside the sandbox), available after `init()`. */
  get boxDir(): string {
    if (!this.boxPath) {
      throw new IsolateError("Sandbox is not initialized; call init() first");
    }
    return this.boxPath;
  }

  /** `isolate --version` output. */
  async version(): Promise<string> {
    const res = await this.exec(["--version"]);
    if (res.code !== 0) {
      throw new IsolateError("isolate --version failed", res.code, res.stderr);
    }
    return res.stdout.trim();
  }

  /**
   * Initialize the sandbox and return the host path of the box directory
   * (the directory visible as `/box` inside the sandbox).
   */
  async init(): Promise<string> {
    const res = await this.exec([...this.cgArgs(), "--init", `--box-id=${this.boxId}`]);
    if (res.code !== 0) {
      throw new IsolateError("isolate --init failed", res.code, res.stderr);
    }
    // isolate prints the sandbox root (`<box_root>/<box_id>`); the directory
    // shared with the sandboxed program is its `box/` subdirectory.
    const root = res.stdout.trim();
    if (!root) {
      throw new IsolateError("isolate --init did not report a box directory");
    }
    this.boxPath = join(root, "box");
    return this.boxPath;
  }

  /** Clean up the sandbox and any leftover processes. */
  async cleanup(): Promise<void> {
    const res = await this.exec([...this.cgArgs(), "--cleanup", `--box-id=${this.boxId}`]);
    this.boxPath = null;
    if (res.code !== 0) {
      throw new IsolateError("isolate --cleanup failed", res.code, res.stderr);
    }
  }

  /** Run `init()` → `fn()` → `cleanup()` and always clean up afterwards. */
  async withBox<T>(fn: (sandbox: this) => Promise<T>): Promise<T> {
    await this.init();
    try {
      return await fn(this);
    } finally {
      await this.cleanup().catch(() => undefined);
    }
  }

  /** Execute a command inside an initialized sandbox. */
  async run(options: RunOptions): Promise<RunResult> {
    const boxDir = this.boxDir;
    const tmp = await mkdtemp(join(tmpdir(), "judger-"));
    const metaPath = join(tmp, "meta.txt");

    try {
      const args: string[] = [
        "--run",
        ...this.cgArgs(),
        `--box-id=${this.boxId}`,
        `--meta=${metaPath}`,
        `--stdout=${STDOUT_FILE}`,
        `--stderr=${STDERR_FILE}`,
      ];

      // stdin is piped to the isolate process (inherited by the sandboxed
      // program), so no temporary stdin file is written into the box.
      if (options.time !== undefined) args.push(`--time=${options.time}`);
      if (options.wallTime !== undefined) args.push(`--wall-time=${options.wallTime}`);
      if (options.memory !== undefined) {
        args.push(this.cgroups ? `--cg-mem=${options.memory}` : `--mem=${options.memory}`);
      }
      if (options.processes !== undefined) args.push(`--processes=${options.processes}`);
      for (const env of options.env ?? []) args.push(`--env=${env}`);
      for (const dir of options.dirs ?? []) args.push(`--dir=${dir}`);
      args.push(...(options.extraArgs ?? []));
      args.push("--", ...options.argv);

      const res = await this.exec(args, options.stdin);

      const meta = await readMeta(metaPath);
      const stdoutBytes = await readBytesIfExists(join(boxDir, STDOUT_FILE));
      const stdout = stdoutBytes.toString("utf8");
      const stderr = await readIfExists(join(boxDir, STDERR_FILE));

      // isolate returns non-zero only when the sandbox itself failed to run;
      // the program's own exit code is stored in the meta file.
      if (res.code !== 0 && !meta.status && !meta.exitcode && !meta.exitsig) {
        throw new IsolateError("isolate --run failed", res.code, res.stderr);
      }

      return {
        exitCode: meta.exitcode !== undefined ? Number(meta.exitcode) : null,
        isolateExitCode: res.code,
        stdout,
        stdoutBytes,
        stderr,
        meta,
        isolateStderr: res.stderr,
      };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private cgArgs(): string[] {
    return this.cgroups ? ["--cg"] : [];
  }

  private exec(args: string[], stdin?: string | Buffer): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (stdout += chunk));
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin);
      child.on("error", (err) => {
        reject(new IsolateError(`failed to spawn ${this.bin}: ${err.message}`));
      });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }
}

async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

async function readBytesIfExists(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch {
    return Buffer.alloc(0);
  }
}

async function readMeta(path: string): Promise<Record<string, string>> {
  const raw = await readIfExists(path);
  const meta: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return meta;
}
