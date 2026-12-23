#!/usr/bin/env node
/**
 * Command-line wrapper around the judger library.
 *
 * Usage:
 *   judger judge <source> [options]
 *   judger check [--isolate-bin <path>]
 *   judger --version
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkIsolate,
  judge,
  resolveLanguageId,
  type Checker,
  type JudgeResult,
  type LanguageId,
} from "./index";

const USAGE = `judger - 基于 ioi/isolate 的命令行判题工具 (Linux / WSL)

用法:
  judger judge <source> [options]     判题
  judger check [options]              检查 isolate 环境是否可用
  judger --version                    显示版本
  judger --help                       显示帮助

judge 选项:
  -l, --lang <language>           语言 (c|cpp|js|ts|rust|python)，默认按扩展名推断
  -t, --tests <dir>               测试用例目录，默认 <source 所在目录>/testcases
      --time <seconds>            时间限制（秒），默认 2
      --memory <MB>               内存限制（MB），默认 256
      --checker <file>            自定义 checker 源文件（只含 check 函数实现）
      --checker-lang <language>   checker 语言，默认按扩展名推断
      --isolate-bin <path>        isolate 可执行文件路径（默认取 PATH 中 isolate）
      --stop-on-first-failure     遇到第一个非 AC 测试点即停止
      --json                      以 JSON 输出完整判题结果
      --verbose                   逐测试点输出结果
  -h, --help                      显示帮助

示例:
  judger judge sol.cpp --tests testcases --time 1 --memory 256
  judger judge sol.cpp --checker checker.cpp
  judger check
`;

interface JudgeCliOptions {
  source: string;
  language: LanguageId;
  testcaseDir: string;
  timeLimit: number;
  memoryLimit: number;
  checker?: Checker;
  isolateBin?: string;
  stopOnFirstFailure: boolean;
  json: boolean;
  verbose: boolean;
}

const EXT_LANG: Record<string, LanguageId> = {
  ".c": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".c++": "cpp",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".ts": "ts",
  ".rs": "rust",
  ".py": "python",
};

function languageFromPath(path: string): LanguageId | undefined {
  return EXT_LANG[extname(path).toLowerCase()];
}

class CliError extends Error {}

function needValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new CliError(`选项 ${flag} 缺少参数`);
  return value;
}

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new CliError(`选项 ${flag} 需要一个正数，收到 "${raw}"`);
  }
  return value;
}

async function parseJudgeArgs(argv: string[]): Promise<JudgeCliOptions> {
  let source: string | undefined;
  let language: LanguageId | undefined;
  let testcaseDir: string | undefined;
  let timeLimit = 2;
  let memoryLimit = 256;
  let checkerPath: string | undefined;
  let checkerLanguage: LanguageId | undefined;
  let isolateBin: string | undefined;
  let stopOnFirstFailure = false;
  let json = false;
  let verbose = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      case "-l":
      case "--lang":
        language = resolveLanguageId(needValue(argv, i, arg));
        i++;
        break;
      case "-t":
      case "--tests":
      case "--testcase-dir":
        testcaseDir = needValue(argv, i, arg);
        i++;
        break;
      case "--time":
      case "--time-limit":
        timeLimit = parsePositiveNumber(needValue(argv, i, arg), arg);
        i++;
        break;
      case "--memory":
      case "--memory-limit":
        memoryLimit = parsePositiveNumber(needValue(argv, i, arg), arg);
        i++;
        break;
      case "--checker":
        checkerPath = needValue(argv, i, arg);
        i++;
        break;
      case "--checker-lang":
        checkerLanguage = resolveLanguageId(needValue(argv, i, arg));
        i++;
        break;
      case "--isolate-bin":
        isolateBin = needValue(argv, i, arg);
        i++;
        break;
      case "--stop-on-first-failure":
        stopOnFirstFailure = true;
        break;
      case "--json":
        json = true;
        break;
      case "--verbose":
        verbose = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new CliError(`未知选项: ${arg}`);
        }
        if (source !== undefined) {
          throw new CliError(`多余的参数: ${arg}`);
        }
        source = arg;
    }
  }

  if (!source) throw new CliError("缺少源文件路径，用法: judger judge <source> [options]");

  const sourcePath = resolve(source);
  if (!existsSync(sourcePath)) {
    throw new CliError(`源文件不存在: ${sourcePath}`);
  }

  const resolvedLanguage = language ?? languageFromPath(sourcePath);
  if (!resolvedLanguage) {
    throw new CliError(`无法从扩展名推断语言，请使用 --lang 指定: ${sourcePath}`);
  }

  const defaultTestsDir = join(dirname(sourcePath), "testcases");
  const testsDir = resolve(
    testcaseDir ?? (existsSync(defaultTestsDir) ? defaultTestsDir : "testcases"),
  );
  if (!existsSync(testsDir)) {
    throw new CliError(`测试用例目录不存在: ${testsDir}`);
  }

  let checker: Checker | undefined;
  if (checkerPath) {
    const checkerFile = resolve(checkerPath);
    if (!existsSync(checkerFile)) {
      throw new CliError(`checker 文件不存在: ${checkerFile}`);
    }
    const resolvedCheckerLanguage = checkerLanguage ?? languageFromPath(checkerFile);
    if (!resolvedCheckerLanguage) {
      throw new CliError(
        `无法从扩展名推断 checker 语言，请使用 --checker-lang 指定: ${checkerFile}`,
      );
    }
    checker = {
      language: resolvedCheckerLanguage,
      code: await readFile(checkerFile, "utf8"),
    };
  } else if (checkerLanguage) {
    throw new CliError("指定了 --checker-lang 但缺少 --checker");
  }

  return {
    source: sourcePath,
    language: resolvedLanguage,
    testcaseDir: testsDir,
    timeLimit,
    memoryLimit,
    ...(checker ? { checker } : {}),
    ...(isolateBin ? { isolateBin } : {}),
    stopOnFirstFailure,
    json,
    verbose,
  };
}

function truncate(text: string, max = 300): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}... (${trimmed.length} chars)`;
}

function printHumanResult(options: JudgeCliOptions, result: JudgeResult): void {
  if (options.verbose || result.verdict !== "AC") {
    console.log(`source:  ${options.source} (${options.language})`);
    console.log(`tests:   ${options.testcaseDir}`);
    if (options.checker) {
      console.log(`checker: ${options.checker.language}`);
    }
    console.log("");
  }

  if (options.verbose) {
    for (const tc of result.testcases) {
      const time = tc.time.toFixed(3).padStart(7);
      const memory = tc.memory.toFixed(1).padStart(6);
      let line = `[${String(tc.index + 1).padStart(3)}] ${tc.verdict.padEnd(3)} ${time}s ${memory} MB`;
      if (tc.message) line += `  ${tc.message}`;
      console.log(line);
    }
    console.log("");
  }

  const passed = result.testcases.filter((tc) => tc.verdict === "AC").length;
  console.log(
    `Verdict:  ${result.verdict}` +
      (result.testcases.length > 0 ? ` (${passed}/${result.testcases.length} passed)` : ""),
  );
  console.log(`Time:     ${result.time.toFixed(3)} s`);
  console.log(`Memory:   ${result.memory.toFixed(1)} MB`);

  if (result.message) {
    console.log(`Message:  ${truncate(result.message, 1200)}`);
  }

  if (result.verdict !== "AC") {
    const failed = result.testcases.filter((tc) => tc.verdict !== "AC");
    if (failed.length > 0 && !options.verbose) {
      console.log("");
      console.log("Failed testcases:");
      for (const tc of failed.slice(0, 5)) {
        let line = `  #${tc.index + 1}: ${tc.verdict} (${tc.time.toFixed(3)}s, ${tc.memory.toFixed(1)}MB)`;
        if (tc.message) line += ` - ${tc.message}`;
        console.log(line);
        if (tc.output.trim()) {
          console.log(`    output: ${truncate(tc.output, 160)}`);
        }
      }
      if (failed.length > 5) {
        console.log(`  ... and ${failed.length - 5} more`);
      }
    } else if (failed.length > 0) {
      for (const tc of failed.slice(0, 20)) {
        if (tc.output.trim()) {
          console.log(`  #${tc.index + 1} output: ${truncate(tc.output, 200)}`);
        }
        if (tc.stderr?.trim()) {
          console.log(`  #${tc.index + 1} stderr: ${truncate(tc.stderr, 200)}`);
        }
      }
    }
  }
}

async function runJudge(argv: string[]): Promise<number> {
  const options = await parseJudgeArgs(argv);
  const code = await readFile(options.source, "utf8");
  const result = await judge(
    {
      language: options.language,
      code,
      problem: {
        testcaseDir: options.testcaseDir,
        timeLimit: options.timeLimit,
        memoryLimit: options.memoryLimit,
        ...(options.checker ? { checker: options.checker } : {}),
      },
    },
    {
      ...(options.isolateBin ? { isolateBin: options.isolateBin } : {}),
      stopOnFirstFailure: options.stopOnFirstFailure,
    },
  );

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          source: options.source,
          language: options.language,
          testcaseDir: options.testcaseDir,
          ...result,
        },
        null,
        2,
      ),
    );
  } else {
    printHumanResult(options, result);
  }
  return result.verdict === "AC" ? 0 : 1;
}

async function runCheck(argv: string[]): Promise<number> {
  let isolateBin: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      return 0;
    } else if (arg === "--isolate-bin") {
      isolateBin = needValue(argv, i, arg);
      i++;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new CliError(`check 未知选项: ${arg}`);
    }
  }

  const result = await checkIsolate(isolateBin ? { bin: isolateBin } : {});
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`ok: ${result.ok}`);
    console.log(`platform: ${result.platform.platform} ${result.platform.arch}`);
    console.log(`isolate: ${result.isolate.bin}${result.isolate.version ? ` (${result.isolate.version})` : ""}`);
    if (result.sandbox) {
      console.log(`sandbox: ${result.sandbox.ok ? "ok" : "failed"} (exit=${result.sandbox.exitCode ?? "?"})`);
    }
    for (const error of result.errors) {
      console.log(`error: ${error}`);
    }
  }
  return result.ok ? 0 : 1;
}

async function readVersion(): Promise<string> {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    console.log(USAGE);
    return 0;
  }
  const command = argv[0];
  if (command === "-v" || command === "--version" || command === "version") {
    console.log(await readVersion());
    return 0;
  }
  if (command === "judge") return runJudge(argv.slice(1));
  if (command === "check" || command === "doctor") return runCheck(argv.slice(1));
  throw new CliError(`未知命令: ${command}\n\n${USAGE}`);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    if (err instanceof CliError) {
      console.error(`错误: ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exitCode = 2;
    }
  });
