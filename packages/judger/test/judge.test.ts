import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { arrayOf, judge, type LanguageId, type Task } from "../src/index";

let root: string;

async function writeCases(
  name: string,
  files: Record<string, string>,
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
      problem: { kind: "stdio", testcaseDir, timeLimit: 2, memoryLimit: 128 },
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
      problem: { kind: "stdio", testcaseDir, timeLimit: 2, memoryLimit: 128 },
    });
    expect(result.verdict).toBe("WA");
    expect(result.testcases[0]?.verdict).toBe("WA");
  });

  it("reports CE for a compile error", async () => {
    const testcaseDir = await writeCases("ce", abCases);
    const result = await judge({
      language: "cpp",
      code: "int main( {",
      problem: { kind: "stdio", testcaseDir, timeLimit: 2, memoryLimit: 128 },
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
      problem: { kind: "stdio", testcaseDir, timeLimit: 0.5, memoryLimit: 64 },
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
      problem: { kind: "stdio", testcaseDir, timeLimit: 2, memoryLimit: 32 },
    });
    expect(result.verdict).toBe("MLE");
  });
});

const addCases = {
  "1.json": JSON.stringify({ args: [1, 2], expected: 3 }),
  "2.json": JSON.stringify({ args: [100, -50], expected: 50 }),
};

const addSolutions = {
  c: `int solve(int a, int b) { return a + b; }`,
  cpp: `int solve(int a, int b) { return a + b; }`,
  js: `function solve(a, b) { return a + b; }`,
  ts: `function solve(a: number, b: number): number { return a + b; }`,
  rust: `fn solve(a: i32, b: i32) -> i32 { a + b }`,
  python: `def solve(a, b):\n    return a + b\n`,
} as const;

describe("function problem with fixed checker", () => {
  it.each(Object.entries(addSolutions))("AC in %s", async (language, code) => {
    const testcaseDir = await writeCases(`add-${language}`, addCases);
    const task: Task = {
      language: language as LanguageId,
      code,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "solve",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
      },
    };
    const result = await judge(task);
    expect(result.verdict).toBe("AC");
    expect(result.testcases).toHaveLength(2);
  });

  it("converts array arguments and return values", async () => {
    const pairCases = {
      "1.json": JSON.stringify({ args: [[2, 7, 11, 15], 9], expected: [0, 1] }),
      "2.json": JSON.stringify({ args: [[3, 2, 4], 6], expected: [1, 2] }),
    };
    const pairSolutions: Record<string, string> = {
      c: `int* solve(int* nums, int numsSize, int target, int* returnSize) {
  for (int i = 0; i < numsSize; i++)
    for (int j = i + 1; j < numsSize; j++)
      if (nums[i] + nums[j] == target) {
        int* r = (int*)malloc(2 * sizeof(int));
        r[0] = i; r[1] = j; *returnSize = 2; return r;
      }
  *returnSize = 0; return NULL;
}`,
      cpp: `vector<int> solve(vector<int> nums, int target) {
  for (int i = 0; i < (int)nums.size(); i++)
    for (int j = i + 1; j < (int)nums.size(); j++)
      if (nums[i] + nums[j] == target) return {i, j};
  return {};
}`,
      js: `function solve(nums, target) {
  for (let i = 0; i < nums.length; i++)
    for (let j = i + 1; j < nums.length; j++)
      if (nums[i] + nums[j] === target) return [i, j];
  return [];
}`,
      ts: `function solve(nums: number[], target: number): number[] {
  for (let i = 0; i < nums.length; i++)
    for (let j = i + 1; j < nums.length; j++)
      if (nums[i] + nums[j] === target) return [i, j];
  return [];
}`,
      rust: `fn solve(nums: Vec<i32>, target: i32) -> Vec<i32> {
  for i in 0..nums.len() {
    for j in (i + 1)..nums.len() {
      if nums[i] + nums[j] == target { return vec![i as i32, j as i32]; }
    }
  }
  vec![]
}`,
      python: `def solve(nums, target):
    for i in range(len(nums)):
        for j in range(i + 1, len(nums)):
            if nums[i] + nums[j] == target:
                return [i, j]
    return []
`,
    };

    for (const [language, code] of Object.entries(pairSolutions)) {
      const testcaseDir = await writeCases(`pair-${language}`, pairCases);
      const result = await judge({
        language: language as LanguageId,
        code,
        problem: {
          kind: "function",
          testcaseDir,
          timeLimit: 1,
          memoryLimit: 256,
          function: {
            name: "solve",
            params: [{ type: arrayOf("int") }, { type: "int" }],
            returnType: arrayOf("int"),
          },
        },
      });
      expect(result.verdict, `${language}: ${result.message ?? ""}`).toBe("AC");
    }
  });

  it("converts all scalar types in rust", async () => {
    const testcaseDir = await writeCases("scalar-rust", {
      "1.json": JSON.stringify({
        args: ["hi", true, 1.5, 123456789],
        expected: "hi|true|1.5|123456789",
      }),
    });
    const result = await judge({
      language: "rust",
      code: `fn solve(s: String, b: bool, d: f64, l: i64) -> String {
  format!("{}|{}|{}|{}", s, b, d, l)
}`,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "solve",
          params: [
            { type: "string" },
            { type: "bool" },
            { type: "double" },
            { type: "long" },
          ],
          returnType: "string",
        },
      },
    });
    expect(result.verdict, result.message ?? "").toBe("AC");
  });

  it("converts all scalar types in cpp (native std::string via libffi)", async () => {
    const testcaseDir = await writeCases("scalar-cpp", {
      "1.json": JSON.stringify({
        args: ["hi", true, 1.5, 123456789],
        expected: "hi|true|1.500000|123456789",
      }),
    });
    const result = await judge({
      language: "cpp",
      code: `string solve(string s, bool b, double d, long long l) {
  return s + "|" + (b ? "true" : "false") + "|" + to_string(d) + "|" + to_string(l);
}`,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "solve",
          params: [
            { type: "string" },
            { type: "bool" },
            { type: "double" },
            { type: "long" },
          ],
          returnType: "string",
        },
      },
    });
    expect(result.verdict, result.message ?? "").toBe("AC");
  });

  it("resolves overloaded C++ functions by demangled parameter types", async () => {
    const testcaseDir = await writeCases("overload-cpp", {
      "1.json": JSON.stringify({ args: [3, 4], expected: 7 }),
    });
    const result = await judge({
      language: "cpp",
      code: `int solve(int a, int b) { return a + b; }
double solve(double a, double b) { return a * b; }`,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "solve",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
      },
    });
    // The signature fixes the parameter types, so solve(int,int) (sum) must
    // be selected rather than solve(double,double) (product).
    expect(result.verdict, result.message ?? "").toBe("AC");
  });

  it("converts nested array arguments and return values", async () => {
    const cases = {
      "1.json": JSON.stringify({ args: [[[1, 2], [3, 4]]], expected: [[2, 1], [4, 3]] }),
    };
    const solutions: Record<string, string> = {
      cpp: `#include <algorithm>
vector<vector<int>> solve(vector<vector<int>> m) {
  for (auto &row : m) reverse(row.begin(), row.end());
  return m;
}`,
      rust: `fn solve(m: Vec<Vec<i32>>) -> Vec<Vec<i32>> {
  m.iter().map(|row| row.iter().rev().cloned().collect()).collect()
}`,
      python: `def solve(m):
    return [list(reversed(row)) for row in m]
`,
    };
    for (const [language, code] of Object.entries(solutions)) {
      const testcaseDir = await writeCases(`nested-${language}`, cases);
      const result = await judge({
        language: language as LanguageId,
        code,
        problem: {
          kind: "function",
          testcaseDir,
          timeLimit: 1,
          memoryLimit: 256,
          function: {
            name: "solve",
            params: [{ type: arrayOf(arrayOf("int")) }],
            returnType: arrayOf(arrayOf("int")),
          },
        },
      });
      expect(result.verdict, `${language}: ${result.message ?? ""}`).toBe("AC");
    }
  });

  it("reports TLE when the function exceeds the time limit", async () => {
    const testcaseDir = await writeCases("func-tle", addCases);
    const result = await judge({
      language: "js",
      code: `function solve(a, b) { while (true) {} }`,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 0.5,
        memoryLimit: 128,
        function: {
          name: "solve",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
      },
    });
    expect(result.verdict).toBe("TLE");
  });

  it.each(["rust", "python"] as const)(
    "reports CE for a syntax error in %s",
    async (language) => {
      const testcaseDir = await writeCases(`func-ce-${language}`, addCases);
      const bad =
        language === "rust"
          ? "fn solve(a: i32, b: i32) -> i32 { a + nope }"
          : "def solve(a, b):\n    return (a + b\n";
      const result = await judge({
        language,
        code: bad,
        problem: {
          kind: "function",
          testcaseDir,
          timeLimit: 1,
          memoryLimit: 256,
          function: {
            name: "solve",
            params: [{ type: "int" }, { type: "int" }],
            returnType: "int",
          },
        },
      });
      expect(result.verdict).toBe("CE");
      expect(result.message).toBeTruthy();
    },
  );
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
  const [a, b] = input.trim().split(/\\s+/).map(Number);
  return Number(output.trim()) === a + b;
}`,
    };
    const base = {
      kind: "stdio" as const,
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

  it("works for a function problem without expected in json", async () => {
    const testcaseDir = await writeCases("func-checker", {
      "1.json": JSON.stringify({ args: [1, 2] }),
      "2.json": JSON.stringify({ args: [7, 8] }),
    });
    const result = await judge({
      language: "js",
      code: addSolutions.js,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "solve",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
        checker: {
          language: "js",
          code: `function check(input, output) {
  const args = JSON.parse(input);
  return JSON.parse(output) === args[0] + args[1];
}`,
        },
      },
    });
    expect(result.verdict).toBe("AC");
  });
});

describe("custom function name from signature", () => {
  const addCustomNameSolutions = {
    c: `int addNumbers(int a, int b) { return a + b; }`,
    cpp: `int addNumbers(int a, int b) { return a + b; }`,
    js: `function addNumbers(a, b) { return a + b; }`,
    ts: `function addNumbers(a: number, b: number): number { return a + b; }`,
    rust: `fn addNumbers(a: i32, b: i32) -> i32 { a + b }`,
    python: `def addNumbers(a, b):\n    return a + b\n`,
  } as const;

  it.each(Object.entries(addCustomNameSolutions))("AC in %s", async (language, code) => {
    const testcaseDir = await writeCases(`custom-name-${language}`, addCases);
    const task: Task = {
      language: language as LanguageId,
      code,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 1,
        memoryLimit: 256,
        function: {
          name: "addNumbers",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
      },
    };
    const result = await judge(task);
    expect(result.verdict, `${language}: ${result.message ?? ""}`).toBe("AC");
  });
});

describe("function time measurement", () => {
  it("reports TLE from measured function time when the function finishes after the limit", async () => {
    const testcaseDir = await writeCases("func-tle-measured", addCases);
    const result = await judge({
      language: "js",
      code: `function solve(a, b) { const t = Date.now(); while (Date.now() - t < 250) {} return a + b; }`,
      problem: {
        kind: "function",
        testcaseDir,
        timeLimit: 0.2,
        memoryLimit: 128,
        function: {
          name: "solve",
          params: [{ type: "int" }, { type: "int" }],
          returnType: "int",
        },
      },
    });
    expect(result.verdict).toBe("TLE");
    expect(result.testcases[0]!.time).toBeGreaterThan(0.2);
  });

  const stdoutSolutions: Record<string, string> = {
    js: `function solve(a, b) { console.log("debug-line"); return a + b; }`,
    rust: `fn solve(a: i32, b: i32) -> i32 { println!("debug-line"); a + b }`,
    python: `def solve(a, b):\n    print("debug-line")\n    return a + b\n`,
  };
  it.each(Object.entries(stdoutSolutions))(
    "includes only the user's stdout in %s",
    async (language, code) => {
      const testcaseDir = await writeCases(`func-stdout-${language}`, addCases);
      const result = await judge({
        language: language as LanguageId,
        code,
        problem: {
          kind: "function",
          testcaseDir,
          timeLimit: 1,
          memoryLimit: 256,
          function: {
            name: "solve",
            params: [{ type: "int" }, { type: "int" }],
            returnType: "int",
          },
        },
      });
      expect(result.verdict).toBe("AC");
      const tc = result.testcases[0]!;
      expect(tc.output).toBe("3");
      expect(tc.stdout).toBe("debug-line\n");
      expect(tc.stdout).not.toContain("START");
    },
  );
});
