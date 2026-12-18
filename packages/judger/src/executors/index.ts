import type { LanguageId } from "../types";
import type { BaseExecutor } from "./base";
import { CExecutor } from "./c";
import { CppExecutor } from "./cpp";
import { JsExecutor } from "./js";
import { PythonExecutor } from "./python";
import { RustExecutor } from "./rust";
import { TsExecutor } from "./ts";

export * from "./base";
export * from "./runtime";

const EXECUTORS: Record<LanguageId, BaseExecutor> = {
  c: new CExecutor(),
  cpp: new CppExecutor(),
  js: new JsExecutor(),
  ts: new TsExecutor(),
  rust: new RustExecutor(),
  python: new PythonExecutor(),
};

export const LANGUAGE_IDS = Object.keys(EXECUTORS) as LanguageId[];

export function getExecutor(language: LanguageId): BaseExecutor {
  const executor = EXECUTORS[language];
  if (!executor) {
    throw new Error(`Unsupported language "${language}". Supported: ${LANGUAGE_IDS.join(", ")}`);
  }
  return executor;
}

const ALIASES: Record<string, LanguageId> = {
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  cxx: "cpp",
  cc: "cpp",
  js: "js",
  javascript: "js",
  node: "js",
  ts: "ts",
  typescript: "ts",
  rust: "rust",
  rs: "rust",
  py: "python",
  python: "python",
  python3: "python",
};

/** Resolve a user-supplied language name (case-insensitive, with aliases). */
export function resolveLanguageId(input: string): LanguageId {
  const key = input.trim().toLowerCase();
  const id = ALIASES[key];
  if (!id) {
    throw new Error(`Unsupported language "${input}". Supported: ${LANGUAGE_IDS.join(", ")}`);
  }
  return id;
}
