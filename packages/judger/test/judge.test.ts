import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { judge, type LanguageId, type Task } from "../src/index";

let root: string;

async function writeCases(
  name: string,
  files: Record<string, string | Buffer>,
): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(dir, file), content);
  }
  return dir;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "judger-test-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const abCases = {
  "1.in": "1 2\n",
  "1.out": "3\n",
  "2.in": "10 20\n",
  "2.out": "30\n",
};

const abSolutions: Record<LanguageId, string> = {
  c: `#include <stdio.h>
int main(void) { int a, b; if (scanf("%d %d", &a, &b) != 2) return 1; printf("%d\\n", a + b); return 0; }`,
  cpp: `#include <bits/stdc++.h>
using namespace std;
int main() { int a, b; cin >> a >> b; cout << a + b << "\\n"; }`,
  js: `const fs = require("node:fs");
const [a, b] = fs.readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);
console.log(a + b);`,
  ts: `const fs = require("node:fs");
const parts: number[] = fs.readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);
const a: number = parts[0]!;
const b: number = parts[1]!;
console.log(a + b);`,
  rust: `use std::io::Read;
fn main() {
    let mut s = String::new();
    std::io::stdin().read_to_string(&mut s).unwrap();
    let v: Vec<i32> = s.split_whitespace().map(|x| x.parse().unwrap()).collect();
    println!("{}", v[0] + v[1]);
}`,
  python: `a, b = map(int, input().split())
print(a + b)
`,
};

describe("stdio problem with fixed checker", () => {
  it.each(Object.entries(abSolutions))("AC in %s", async (language, code) => {
    const testcaseDir = await writeCases(`ab-${language}`, abCases);
    const task: Task = {
      language: language as LanguageId,
      code,
      problem: { testcaseDir, timeLimit: 2, memoryLimit: 128 },
    };
    const result = await judge(task);
    expect(result.verdict).toBe("AC");
    expect(result.testcases).toHaveLength(2);
    expect(result.testcases.every((tc) => tc.verdict === "AC")).toBe(true);
  });

  it("reports WA for a wrong answer", async () => {
    const testcaseDir = await writeCases("wa", abCases);
    const result = await judge({
      language: "cpp",
      code: abSolutions.cpp.replace("a + b", "a - b"),
      problem: { testcaseDir, timeLimit: 2, memoryLimit: 128 },
    });
    expect(result.verdict).toBe("WA");
    expect(result.testcases[0]?.verdict).toBe("WA");
  });

  it("reports CE for a compile error", async () => {
    const testcaseDir = await writeCases("ce", abCases);
    const result = await judge({
      language: "cpp",
      code: "int main( {",
      problem: { testcaseDir, timeLimit: 2, memoryLimit: 128 },
    });
    expect(result.verdict).toBe("CE");
    expect(result.message).toBeTruthy();
    expect(result.testcases).toHaveLength(0);
  });

  it("reports TLE", async () => {
    const testcaseDir = await writeCases("tle", {
      "1.in": "\n",
      "1.out": "ok\n",
    });
    const result = await judge({
      language: "cpp",
      code: "int main() { volatile unsigned long x = 0; while (1) x++; }",
      problem: { testcaseDir, timeLimit: 0.5, memoryLimit: 64 },
    });
    expect(result.verdict).toBe("TLE");
  });

  it("reports MLE", async () => {
    const testcaseDir = await writeCases("mle", {
      "1.in": "\n",
      "1.out": "ok\n",
    });
    const code = `#include <stdlib.h>
#include <stdio.h>
int main(void) {
  size_t n = 64 * 1024 * 1024;
  volatile char *p = malloc(n);
  if (!p) return 2;
  for (size_t i = 0; i < n; i += 4096) p[i] = 1;
  printf("%d\\n", p[0]);
  return 0;
}`;
    const result = await judge({
      language: "c",
      code,
      problem: { testcaseDir, timeLimit: 2, memoryLimit: 32 },
    });
    expect(result.verdict).toBe("MLE");
  });
});

describe("custom checker", () => {
  it("accepts valid answers with a js checker and no .out files", async () => {
    const testcaseDir = await writeCases("ab-checker", {
      "1.in": "1 2\n",
      "2.in": "10 20\n",
    });
    const checker = {
      language: "js" as const,
      code: `function check(input, output) {
  const text = new TextDecoder().decode(input);
  const [a, b] = text.trim().split(/\\s+/).map(Number);
  const out = new TextDecoder().decode(output).trim();
  return Number(out) === a + b;
}`,
    };
    const base = {
      testcaseDir,
      timeLimit: 2,
      memoryLimit: 128,
      checker,
    };

    const accepted = await judge({
      language: "cpp",
      code: `#include <bits/stdc++.h>
using namespace std;
int main() { int a, b; cin >> a >> b; cout << "  " << a + b << "  \\n"; }`,
      problem: base,
    });
    expect(accepted.verdict).toBe("AC");

    const wrong = await judge({
      language: "cpp",
      code: abSolutions.cpp.replace("a + b", "a - b"),
      problem: base,
    });
    expect(wrong.verdict).toBe("WA");
  });

  it("ignores .out files when a custom checker is present", async () => {
    const testcaseDir = await writeCases("checker-ignores-out", {
      "1.in": "1 2\n",
      "1.out": "this-would-not-match\n",
    });
    const result = await judge({
      language: "js",
      code: abSolutions.js,
      problem: {
        testcaseDir,
        timeLimit: 2,
        memoryLimit: 128,
        checker: {
          language: "js",
          code: `function check(input, output) {
  const [a, b] = new TextDecoder().decode(input).trim().split(/\\s+/).map(Number);
  return Number(new TextDecoder().decode(output).trim()) === a + b;
}`,
        },
      },
    });
    expect(result.verdict).toBe("AC");
  });

  it("reports IE when the checker does not return a boolean", async () => {
    const testcaseDir = await writeCases("checker-non-bool", {
      "1.in": "1 2\n",
    });
    const result = await judge({
      language: "js",
      code: abSolutions.js,
      problem: {
        testcaseDir,
        timeLimit: 2,
        memoryLimit: 128,
        checker: {
          language: "python",
          code: `def check(input, output):
    return 1
`,
        },
      },
    });
    expect(result.verdict).toBe("IE");
    expect(result.testcases[0]?.message).toContain("boolean");
  });

  it("reports IE when the checker fails to compile", async () => {
    const testcaseDir = await writeCases("checker-ce", {
      "1.in": "1 2\n",
    });
    const result = await judge({
      language: "js",
      code: abSolutions.js,
      problem: {
        testcaseDir,
        timeLimit: 2,
        memoryLimit: 128,
        checker: {
          language: "cpp",
          code: `bool check(const std::string &input, const std::string &output) { return nope; }`,
        },
      },
    });
    expect(result.verdict).toBe("IE");
    expect(result.message).toContain("checker");
  });
});

describe("custom checker bytes contract", () => {
  const binaryInput = Buffer.from([0x00, 0xff, 0x80, 0x41]);
  const echoProgram = `import sys
sys.stdout.buffer.write(sys.stdin.buffer.read())
`;

  const binaryCheckers: Record<string, string> = {
    js: `function check(input, output) {
  return input instanceof Uint8Array && input.length === 4 &&
    input[0] === 0 && input[1] === 255 && input[2] === 128 && input[3] === 65 &&
    output instanceof Uint8Array && output.length === 4 && output[3] === 65;
}`,
    ts: `function check(input: Uint8Array, output: Uint8Array): boolean {
  return input instanceof Uint8Array && input.length === 4 &&
    input[0] === 0 && input[1] === 255 && input[2] === 128 && input[3] === 65 &&
    output.length === 4 && output[3] === 65;
}`,
    python: `def check(input, output):
    return isinstance(input, bytes) and input == bytes([0, 255, 128, 65]) and output == input
`,
    rust: `fn check(input: &[u8], output: &[u8]) -> bool {
    let want: [u8; 4] = [0, 255, 128, 65];
    input == &want[..] && output == &want[..]
}`,
    c: `bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize) {
  const uint8_t want[4] = {0, 255, 128, 65};
  if (inputSize != 4 || outputSize != 4) return false;
  for (size_t i = 0; i < 4; i++) {
    if (input[i] != want[i] || output[i] != want[i]) return false;
  }
  return true;
}`,
    cpp: `bool check(const std::string &input, const std::string &output) {
  std::string want;
  want.push_back('\\0');
  want.push_back((char)255);
  want.push_back((char)128);
  want.push_back('A');
  return input == want && output == want;
}`,
  };

  it.each(Object.entries(binaryCheckers))(
    "passes raw binary stdio bytes to a %s checker",
    async (language, code) => {
      const testcaseDir = await writeCases(`binary-checker-${language}`, {
        "1.in": binaryInput,
      });
      const result = await judge({
        language: "python",
        code: echoProgram,
        problem: {
          testcaseDir,
          timeLimit: 2,
          memoryLimit: 128,
          checker: { language: language as LanguageId, code },
        },
      });
      expect(
        result.verdict,
        `${language}: ${result.message ?? result.testcases[0]?.message ?? ""}`,
      ).toBe("AC");
    },
  );

  it("rejects a wrong binary output with a custom checker", async () => {
    const testcaseDir = await writeCases("binary-checker-wa", {
      "1.in": binaryInput,
    });
    const result = await judge({
      language: "python",
      code: `import sys
sys.stdout.buffer.write(b"A")
`,
      problem: {
        testcaseDir,
        timeLimit: 2,
        memoryLimit: 128,
        checker: { language: "js", code: binaryCheckers.js! },
      },
    });
    expect(result.verdict).toBe("WA");
  });

  it("NUL-terminates C checker buffers and keeps size equal to the raw byte count", async () => {
    const testcaseDir = await writeCases("c-checker-nul", {
      "1.in": "6 7\n",
    });
    const result = await judge({
      language: "python",
      code: `print(13)
`,
      problem: {
        testcaseDir,
        timeLimit: 2,
        memoryLimit: 128,
        checker: {
          language: "c",
          code: `bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize) {
  if (inputSize != 4 || outputSize != 3) return false;
  if (input[inputSize] != '\\0' || output[outputSize] != '\\0') return false;
  int a, b, c;
  if (sscanf((const char *)input, "%d %d", &a, &b) != 2) return false;
  if (sscanf((const char *)output, "%d", &c) != 1) return false;
  return c == a + b;
}`,
        },
      },
    });
    expect(
      result.verdict,
      result.message ?? result.testcases[0]?.message ?? "",
    ).toBe("AC");
  });
});
