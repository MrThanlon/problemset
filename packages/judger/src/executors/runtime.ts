import { existsSync } from "node:fs";
import { dirname } from "node:path";

/** PATH exposed inside the sandbox for toolchains living under /usr. */
export const TOOLCHAIN_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Node.js runtime used for js/ts preprocess and execution (the node running the judger). */
export function nodeRuntime(): { bin: string; dir: string } {
  const bin = process.execPath;
  return { bin, dir: dirname(bin) };
}

const PYTHON_CANDIDATES = ["/usr/bin/python3", "/usr/local/bin/python3"];

export function pythonBinary(): string {
  for (const candidate of PYTHON_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return "python3";
}
