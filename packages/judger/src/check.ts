import { IsolateError, IsolateSandbox, type IsolateOptions } from "./isolate";

export interface CheckResult {
  /** True when platform, isolate binary and sandbox smoke test all pass. */
  ok: boolean;
  platform: {
    platform: string;
    arch: string;
    supported: boolean;
  };
  isolate: {
    /** Resolved isolate binary path / name. */
    bin: string;
    version?: string;
    error?: string;
  };
  sandbox?: {
    ok: boolean;
    stdout?: string;
    exitCode?: number | null;
    meta?: Record<string, string>;
    error?: string;
  };
  errors: string[];
}

export interface CheckOptions extends IsolateOptions {
  /** Box id used for the smoke test (default: 0). */
  boxId?: number;
  /** Enable cgroups for the smoke test (default: true). */
  cgroups?: boolean;
}

/**
 * Programmatic health check: verifies the host is linux amd64, the isolate
 * binary is runnable, and a sandbox can run `/bin/echo isolate-ok`.
 * Never throws; inspect `ok` and `errors` instead.
 */
export async function checkIsolate(options: CheckOptions = {}): Promise<CheckResult> {
  const errors: string[] = [];
  const platformSupported = process.platform === "linux" && process.arch === "x64";
  const result: CheckResult = {
    ok: false,
    platform: {
      platform: process.platform,
      arch: process.arch,
      supported: platformSupported,
    },
    isolate: { bin: options.bin ?? "isolate" },
    errors,
  };

  if (!platformSupported) {
    errors.push(`isolate requires linux amd64 (current: ${process.platform} ${process.arch})`);
    return result;
  }

  const sandbox = new IsolateSandbox({
    ...options,
    boxId: options.boxId ?? 0,
    cgroups: options.cgroups ?? true,
  });
  result.isolate.bin = sandbox.bin;

  try {
    result.isolate.version = await sandbox.version();
  } catch (err) {
    const message = err instanceof IsolateError ? `${err.message} ${err.stderr}`.trim() : String(err);
    result.isolate.error = message;
    errors.push(`isolate binary check failed: ${message}`);
    return result;
  }

  try {
    await sandbox.init();
    const res = await sandbox.run({
      argv: ["/bin/echo", "isolate-ok"],
      time: 1,
      wallTime: 2,
      memory: 65536,
      processes: 1,
    });
    const passed = res.exitCode === 0 && res.stdout.trim() === "isolate-ok";
    result.sandbox = {
      ok: passed,
      stdout: res.stdout.trim(),
      exitCode: res.exitCode,
      meta: res.meta,
    };
    if (!passed) {
      errors.push(
        `sandbox smoke test failed: exitCode=${res.exitCode}, stdout=${JSON.stringify(res.stdout)}`,
      );
    }
  } catch (err) {
    const message = err instanceof IsolateError ? `${err.message} ${err.stderr}`.trim() : String(err);
    result.sandbox = { ok: false, error: message };
    errors.push(`sandbox smoke test failed: ${message}`);
  } finally {
    await sandbox.cleanup().catch(() => undefined);
  }

  result.ok = errors.length === 0;
  return result;
}
