import type { LanguageId } from "../types";

/**
 * A custom checker is a single function `check(input, output) -> bool` written
 * in a supported language. Both parameters are raw bytes; there is no JSON
 * encoding anywhere in the checker path.
 *
 * The executor appends a small language-specific `main` to the checker source
 * and compiles/runs it like any other standalone program:
 *
 *   1. read `/box/__judger_input__` and `/box/__judger_output__` as raw bytes;
 *   2. call `check(input, output)`;
 *   3. write one byte to `/box/__judger_result__`: `0x01` = true (AC),
 *      `0x00` = false (WA); a non-boolean result exits non-zero (IE).
 *
 * File names are shared with `judge.ts` (which writes the input/output files
 * and reads the result file).
 */
export const CHECKER_INPUT_FILE = "__judger_input__";
export const CHECKER_OUTPUT_FILE = "__judger_output__";
export const CHECKER_RESULT_FILE = "__judger_result__";

const INPUT_PATH = `/box/${CHECKER_INPUT_FILE}`;
const OUTPUT_PATH = `/box/${CHECKER_OUTPUT_FILE}`;
const RESULT_PATH = `/box/${CHECKER_RESULT_FILE}`;

function wrapJsChecker(source: string): string {
  return `${source}

;(() => {
  const __judger_fs = require("node:fs");
  const __judger_input = new Uint8Array(__judger_fs.readFileSync(${JSON.stringify(INPUT_PATH)}));
  const __judger_output = new Uint8Array(__judger_fs.readFileSync(${JSON.stringify(OUTPUT_PATH)}));
  const __judger_result = check(__judger_input, __judger_output);
  if (typeof __judger_result !== "boolean") {
    console.error("checker: check must return a boolean");
    process.exit(1);
  }
  __judger_fs.writeFileSync(
    ${JSON.stringify(RESULT_PATH)},
    Buffer.from([__judger_result ? 1 : 0]),
  );
})();
`;
}

function wrapPythonChecker(source: string): string {
  return `${source}


def __judger_main():
    with open(${JSON.stringify(INPUT_PATH)}, "rb") as __judger_in_file:
        __judger_input = __judger_in_file.read()
    with open(${JSON.stringify(OUTPUT_PATH)}, "rb") as __judger_out_file:
        __judger_output = __judger_out_file.read()
    __judger_result = check(__judger_input, __judger_output)
    if type(__judger_result) is not bool:
        raise SystemExit("checker: check must return a boolean")
    with open(${JSON.stringify(RESULT_PATH)}, "wb") as __judger_result_file:
        __judger_result_file.write(b"\\x01" if __judger_result else b"\\x00")


__judger_main()
`;
}

function wrapCChecker(source: string): string {
  return `#define _POSIX_C_SOURCE 200809L
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <math.h>
#include <time.h>

bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize);

${source}

static uint8_t *__judger_read(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (!f) {
    fprintf(stderr, "checker: cannot open %s\\n", path);
    return NULL;
  }
  if (fseek(f, 0, SEEK_END) != 0) {
    fclose(f);
    return NULL;
  }
  long size = ftell(f);
  if (size < 0) {
    fclose(f);
    return NULL;
  }
  rewind(f);
  uint8_t *buf = (uint8_t *)malloc((size_t)size + 1);
  if (!buf) {
    fclose(f);
    return NULL;
  }
  if (size > 0 && fread(buf, 1, (size_t)size, f) != (size_t)size) {
    free(buf);
    fclose(f);
    return NULL;
  }
  fclose(f);
  // Allocate size + 1 and NUL-terminate so user code can use sscanf/strlen
  // directly on the buffer; len still reports the exact raw byte count, and
  // the payload itself may contain embedded NULs.
  buf[(size_t)size] = '\\0';
  *len = (size_t)size;
  return buf;
}

int main(void) {
  size_t __judger_in_len = 0, __judger_out_len = 0;
  uint8_t *__judger_in = __judger_read(${JSON.stringify(INPUT_PATH)}, &__judger_in_len);
  if (!__judger_in) return 1;
  uint8_t *__judger_out = __judger_read(${JSON.stringify(OUTPUT_PATH)}, &__judger_out_len);
  if (!__judger_out) {
    free(__judger_in);
    return 1;
  }
  bool __judger_result = check(__judger_in, __judger_in_len, __judger_out, __judger_out_len);
  FILE *__judger_f = fopen(${JSON.stringify(RESULT_PATH)}, "wb");
  if (!__judger_f) {
    free(__judger_in);
    free(__judger_out);
    return 1;
  }
  int __judger_ok = fputc(__judger_result ? 1 : 0, __judger_f) != EOF;
  if (fclose(__judger_f) != 0) __judger_ok = 0;
  free(__judger_in);
  free(__judger_out);
  return __judger_ok ? 0 : 1;
}
`;
}

function wrapCppChecker(source: string): string {
  return `#include <bits/stdc++.h>
using namespace std;

bool check(const std::string &input, const std::string &output);

${source}

static std::string __judger_read(const char *path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) {
    std::fprintf(stderr, "checker: cannot open %s\\n", path);
    std::exit(1);
  }
  return std::string(
      (std::istreambuf_iterator<char>(in)),
      std::istreambuf_iterator<char>());
}

int main() {
  std::string __judger_input = __judger_read(${JSON.stringify(INPUT_PATH)});
  std::string __judger_output = __judger_read(${JSON.stringify(OUTPUT_PATH)});
  bool __judger_result = check(__judger_input, __judger_output);
  std::ofstream out(${JSON.stringify(RESULT_PATH)}, std::ios::binary);
  if (!out) return 1;
  out.put(__judger_result ? 1 : 0);
  out.flush();
  return out.good() ? 0 : 1;
}
`;
}

function wrapRustChecker(source: string): string {
  return `${source}

fn main() {
    let __judger_input = std::fs::read(${JSON.stringify(INPUT_PATH)}).expect("checker: read input");
    let __judger_output = std::fs::read(${JSON.stringify(OUTPUT_PATH)}).expect("checker: read output");
    let __judger_result = check(&__judger_input, &__judger_output);
    std::fs::write(${JSON.stringify(RESULT_PATH)}, [__judger_result as u8]).expect("checker: write result");
}
`;
}

/** Wrap a checker function source into a standalone program for `language`. */
export function wrapCheckerSource(language: LanguageId, source: string): string {
  switch (language) {
    case "js":
    case "ts":
      return wrapJsChecker(source);
    case "python":
      return wrapPythonChecker(source);
    case "c":
      return wrapCChecker(source);
    case "cpp":
      return wrapCppChecker(source);
    case "rust":
      return wrapRustChecker(source);
  }
}
