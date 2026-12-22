# 执行器与自定义 checker 设计

## 1. 范围

judger 目前**只支持 stdio 题**：提交代码是完整的标准输入/输出程序。题目可选配自定义 checker。函数题（`FunctionProblem` / `FunctionSignature` / `ValueType` / 函数 runner 体系）已经整体移除，等需要时再重新设计。

核心约束：

- **只有 stdio**：`Problem = { testcaseDir, timeLimit, memoryLimit, checker? }`，没有 `kind`。
- **自定义 checker 签名固定**：`check(input: bytes, output: bytes) -> bool`，不再随题型变化。
- **checker 参数不经过 JSON / base64**：输入与输出以原始字节文件的形式直接交给 checker 程序。
- **没有预编译 runner**：checker 和普通提交一样，在预处理阶段被包装成独立程序后在沙箱内编译/运行；不需要 libffi、cJSON、cargo、ELF 符号发现或动态库加载。

## 2. 目录结构

```
src/
├── types.ts                   Task / Problem / Checker
├── testcases.ts               *.in（Buffer）+ *.out（文本，可选）
├── checker.ts                 固定 checker：空白无关 token 比较
├── judge.ts                   judge 主流程、固定/自定义 checker 调度
├── isolate.ts                 isolate CLI 封装（不感知题型）
├── index.ts                   对外导出
└── executors/
    ├── base.ts                BaseExecutor 抽象（preprocess / execute）
    ├── checker-wrapper.ts     把各语言 checker 函数包装成独立程序
    ├── c.ts / cpp.ts / js.ts / ts.ts / rust.ts / python.ts
    ├── runtime.ts             node / python 运行时路径
    └── index.ts               语言注册与 getExecutor
```

不再存在的文件/目录：`valueType.ts`、`runner.ts`、`executors/glue.ts`、`executors/runner/`、`scripts/build-runners.sh`。`tsdown.config.ts` 也不需要复制任何 runner 文件到 `dist/`。

## 3. 调用链

```
judge(task)
  │
  ├─ loadTestcases(problem)               宿主读取 *.in 为 Buffer；无 checker 时读 *.out
  │
  ├─ sandbox.init()                       提交沙箱（boxId = 0）
  ├─ executor.preprocess({source: task.code})
  │     C/C++/Rust: 源码经 stdin 喂给编译器 → /box/main
  │     JS/TS: 写入 main.js / main.ts → 语法检查
  │     Python: 写入 main.py → py_compile
  │
  ├─ problem.checker?                     创建 checker 沙箱（boxId = boxId + 1）
  │     checkerExecutor.preprocess({source: checker.code, checker: true})
  │       → 先用 checker-wrapper.ts 把函数包装成独立程序，再做同样的编译/语法检查
  │
  └─ 对每个用例:
        executor.execute(提交程序, stdin = testcase.input)
        analyzeRun(exec)                  MLE / TLE / RE / 正常
        │
        ├─ 无 verdict（用户程序正常结束）→ evaluateChecker()
        │     无自定义 checker: compareTokens(stdout, expected) → AC / WA
        │     有自定义 checker:
        │       1. 写 /box/__judger_input__  = testcase.input（原始字节）
        │       2. 写 /box/__judger_output__ = 用户程序 stdout（原始字节）
        │       3. 删除 /box/__judger_result__
        │       4. execute(checker 程序, stdin = 空)
        │       5. 读 /box/__judger_result__（必须恰好 1 字节 0x00 / 0x01）
        │          → AC / WA；其余情况（崩溃、超时、非布尔返回值等）→ IE
        │
        └─ 汇总 TestcaseResult { index, verdict, time, memory, output, stderr?, message? }
```

## 4. 测试用例契约

- 目录中匹配 `*.in` 的文件按文件名自然排序（`Intl.Collator(..., numeric: true)`）。
- `.in` 始终用 `readFile(path)` 读成 `Buffer`，任意二进制安全（含 NUL、非 UTF-8 字节）。
- 没有自定义 checker 时必须存在同名 `.out`，按 UTF-8 读取为字符串。
- 有自定义 checker 时完全忽略 `.out`（可以不存在）。
- 错误信息：目录不存在 / 读文件失败 / 没有 `*.in` 都抛 `TestcaseError`。

固定 checker（无 `checker`）对 stdout（`Buffer.toString("utf8")`，非 UTF-8 字节变 U+FFFD）和 `.out` 做空白分词的 token 比较。

## 5. 自定义 checker 契约

### 5.1 签名与类型

入口名固定 `check`，返回 `bool`。两个参数都是原始字节：

| 语言 | checker 写法 | `input` / `output` 类型 |
| --- | --- | --- |
| js | `function check(input, output)` | `Uint8Array` |
| ts | `function check(input: Uint8Array, output: Uint8Array): boolean` | `Uint8Array` |
| python | `def check(input, output)` | `bytes` |
| rust | `fn check(input: &[u8], output: &[u8]) -> bool` | `&[u8]` |
| c | `bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize)` | 指针 + `size_t`（可含 NUL） |
| cpp | `bool check(const std::string &input, const std::string &output)` | `std::string` 按长度构造（可含 NUL） |

C 的一个逻辑 `bytes` 参数展开为「指针 + `size_t` 长度」两个形参（与常见 C 风格一致）；C/C++/Rust 的包装源码会在用户代码前放置 `check` 的函数声明/头文件，签名写错会在预处理阶段编译失败（判 IE，`checker error: ...`）。

C 包装器读取文件时分配 `size + 1` 字节并在 `buf[size]` 写入 `'\0'`，同时 `size` 保持原始字节数（不把终止符计入长度，缓冲区内容可含内嵌 NUL）。这样用户可以直接 `sscanf((const char *)input, ...)`。

### 5.2 字节传递：原始文件，不用 JSON

judge 在每个用例判分前把两个字节块写入 checker 沙箱的 `/box`：

| 文件名（沙箱内） | 内容 |
| --- | --- |
| `/box/__judger_input__` | 用例 `.in` 的原始字节 |
| `/box/__judger_output__` | 用户程序 stdout 的原始字节 |
| `/box/__judger_result__` | checker 写出的结果：单字节 `0x01`（true）或 `0x00`（false） |

checker 进程的 stdin 不使用（传空）。这三个常量定义在 `checker-wrapper.ts`，`judge.ts` 直接复用。

为什么用文件而不是 stdin 帧/JSON/base64：

- JSON 字符串无法无损携带任意字节，base64 需要额外的编解码层；
- 文件天然按字节读写，各语言标准库一行代码就能拿到完整字节串，C/C++/Rust 也不需要手写长度帧解析；
- 两个输入文件在 checker 专属沙箱内，每个用例覆盖写入，结果文件在每个用例前删除，避免脏数据。

### 5.3 生成包装程序

`checker-wrapper.ts` 的 `wrapCheckerSource(language, source)` 把用户写的函数实现包装成独立程序：

- **JS / TS**：在源码后追加一个 IIFE，用 `require("node:fs").readFileSync` 读两个文件 → `new Uint8Array(...)`，调用 `check`，检查 `typeof result === "boolean"`（否则 `process.exit(1)`），用 `writeFileSync(..., Buffer.from([result ? 1 : 0]))` 写结果。
- **Python**：追加 `def __judger_main(): ...; __judger_main()`，用二进制模式 `open(..., "rb")` 读文件为 `bytes`，`type(result) is not bool` 时 `raise SystemExit(...)`，写单字节 `b"\x01"/b"\x00"`。
- **C**：在用户源码前加常用头文件（`stddef/stdint/stdio/stdlib/string/stdbool/math/time`）与 `check` 原型；后加 `__judger_read`（`fopen/fseek/ftell/fread`，可含 NUL；分配 `size + 1` 并在 `buf[size]` 补 `'\0'`，方便 `sscanf`）与 `main`，`fputc(result ? 1 : 0, ...)` 写结果。
- **C++**：在用户源码前加 `<bits/stdc++.h>`、`using namespace std;` 与 `check(const std::string&, const std::string&)` 原型；后加二进制 `std::ifstream`/`std::ofstream` 的读取与写结果 `main`，`std::string` 构造保留内嵌 NUL。
- **Rust**：在用户源码后追加 `fn main()`，用 `std::fs::read` 得到 `Vec<u8>`，调用 `check(&input, &output)`，`std::fs::write(path, [result as u8])`。

包装后的源码交给对应 executor 的普通预处理流程（与 stdio 提交完全相同），因此不需要任何单独的 runner 机制。

### 5.4 结果与错误

- `true` → AC，`false` → WA。
- 检查顺序：OOM（`cg-oom-killed`）→ IE；`status: TO` → IE（checker timed out）；`exitCode !== 0` → IE（`checker failed: <stderr>`）；结果文件缺失/长度不是 1/字节不是 0 或 1 → IE（`checker did not return a boolean`）。
- 动态语言包装代码会显式校验返回值为严格布尔（JS `typeof`、Python `type(...) is bool`），否则以非零退出，judge 报 IE。
- 静态语言：Rust/C/C++ 的返回类型由编译器保证；签名与约定不符 → checker 预处理失败 → IE（`checker error: ...`）。
- checker 自身的资源限制：CPU 5s、wall 10s、内存 256MB、进程 64。checker 的编译在预处理限制内（CPU 10s、wall 30s、内存 1024MB）。
- 只有用户程序正常结束（无 TLE/MLE/RE/CE）才会调用 checker。

## 6. 执行器接口

```ts
interface PreprocessContext {
  sandbox: IsolateSandbox;
  boxDir: string;
  source: string;
  /** true 表示 source 是 checker 函数，需要包装成独立程序 */
  checker?: boolean;
  limits: PreprocessLimits;
}
interface PreparedProgram { argv: string[]; dirs: string[]; env: string[]; }
interface ExecuteResult {
  exitCode: number | null;
  isolateExitCode: number | null;
  stdout: string;        // UTF-8 lossy，用于展示/固定 token 比较
  stdoutBytes: Buffer;   // 原始字节，用于自定义 checker
  stderr: string;
  meta: Record<string, string>;
  isolateStderr: string;
}
```

各语言预处理：

| 语言 | `source` 处理 | 编译 / 检查命令（沙箱内） | 执行 argv |
| --- | --- | --- | --- |
| c | checker 时 `wrapCheckerSource("c", ...)` | `gcc -x c -O2 -std=c17 -pipe -o main - -lm`（源码走 stdin） | `./main` |
| cpp | checker 时 `wrapCheckerSource("cpp", ...)` | `g++ -x c++ -O2 -std=c++17 -pipe -o main -`（源码走 stdin） | `./main` |
| rust | checker 时 `wrapCheckerSource("rust", ...)` | `rustc -O --edition=2021 -C linker=/usr/bin/gcc -o main -`（源码走 stdin） | `./main` |
| js | checker 时 `wrapCheckerSource("js", ...)` → `main.js` | `node --check main.js` | `node main.js` |
| ts | checker 时 `wrapCheckerSource("ts", ...)` → `main.ts` | `stripTypeScriptTypes(main.ts)` | `node --no-warnings --experimental-strip-types main.ts` |
| python | checker 时 `wrapCheckerSource("python", ...)` → `main.py` | `python3 -m py_compile main.py` | `python3 main.py` |

`ExecuteResult` 不再包含 `elapsed`（之前仅用于函数耗时计算）；`TestcaseResult` 不再包含函数题专用的 `stdout` 字段，`output` 即用户程序 stdout（UTF-8 lossy）。时间/内存取自 isolate meta：`time`（秒）、`cg-mem` / `max-rss`（MB）。

## 7. 沙箱与用例隔离

- 提交与 checker 使用两个独立 box（`boxId` 默认 0，`checkerBoxId` 默认 `boxId + 1`），checker 不会污染提交的 `/box`。
- `.in` 通过 stdin 管道传给提交程序，不写入提交 box；`.out` 只存在于宿主内存。
- checker 的 `input`/`output` 文件只写入 checker box，且只在判分阶段存在。
- isolate 挂载的只读目录只有编译/运行时需要的 `/usr`（以及 node/python 运行时目录），宿主 `testcaseDir` 不映射。
- 固定 checker 的隔离限制：CPU = `timeLimit`，wall = `max(timeLimit*2, timeLimit+1)`，进程上限 64，内存 = `memoryLimit` MB（`--cg-mem`）。
- 预处理限制：CPU 10s、wall 30s、内存 1024MB、进程 64。

## 8. 扩展新语言清单

1. 新建 `src/executors/<lang>.ts`，实现 `BaseExecutor`：在 `preprocess` 中根据 `ctx.checker` 决定是否包装源码，然后把该语言的普通程序编译/语法检查流程跑通。
2. 在 `src/executors/index.ts` 注册 executor 与语言别名。
3. 在 `checker-wrapper.ts` 的 `wrapCheckerSource` 中为该语言追加包装 `main`（读两个字节文件 → 调用 `check` → 写单字节结果；动态语言校验返回值为严格布尔）。
4. 在 `src/types.ts` 的 `LanguageId` 与 `Checker` 文档表中补充该语言。
5. 补充测试（固定 checker 的 stdio AC/WA/CE/TLE/MLE + 该语言的自定义 checker，含二进制 `0x00/0xff/0x80` 用例）。

## 9. 已知限制

- 只支持 stdio 题；函数题相关类型与执行方式已移除。
- C/C++/Rust 的 checker 每次预处理都要在沙箱内编译一次（与编译普通提交同量级）；JS/Python 解释执行。
- 生成包装程序会向 checker 源码前/后追加代码：C/C++ 会强制包含常用头文件（C++ 为 `<bits/stdc++.h>` + `using namespace std;`），并预先声明 `check` 的约定签名；用户 checker 代码不要自己定义 `main` 或与 `__judger_*` 冲突的名字。
- checker 的 stdout/stderr 不参与判分；失败时 stderr 会带进 IE 的 message。
- `/box/__judger_input__`、`/box/__judger_output__`、`/box/__judger_result__` 是约定路径；如果未来修改沙箱挂载点，需要同步修改 `checker-wrapper.ts`。
- `output` 字段是 UTF-8 lossy 字符串；固定 token 比较也基于该字符串。需要精确处理任意二进制时请使用自定义 checker（`stdoutBytes` 原始字节）。
