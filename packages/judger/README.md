# judger

基于 [ioi/isolate](https://github.com/ioi/isolate) 的沙箱代码判题器，提供**编程接口（npm 包 / 库）和命令行工具 `judger`**（仅支持 **Linux**，Windows 下请在 WSL 中运行）。

当前只支持经典的 **stdio 题**（完整程序，标准输入输出），同时支持自定义 checker。

## 安装（在 WSL / Linux 中执行）

```bash
# 1. 安装本包（Node >= 22.18）
pnpm add @mrthanlon/judger        # 或 npm i @mrthanlon/judger
```

本包**不包含 isolate 二进制**，使用前需要手动安装 [ioi/isolate](https://github.com/ioi/isolate)（需要 Linux 环境与 setuid root 权限；官方安装包以 amd64 为主，arm64 为实验性支持）：

```bash
# 方式一：在 node_modules/@mrthanlon/judger 目录下用随包脚本从源码编译安装（需要 gcc / make / sudo）
bash scripts/setup-isolate.sh

# 方式二：自行通过发行版包管理器安装 isolate，并保证 isolate 在 PATH 中
```

> 在 problemset 仓库内开发时，可在根目录用 `pnpm judger:setup` 完成 isolate 安装。
> 不需要预编译任何 runner 二进制——包括自定义 checker 在内，所有语言的程序都在沙箱内按需编译/解释执行。

- 脚本安装细节：拉取 `https://github.com/ioi/isolate` 到 `third_party/isolate` → 编译 → `sudo make install`（setuid 二进制、配置、systemd 单元）→ 创建 `isolate` 用户与 subuid/subgid → 启动 `isolate.service`（cgroup keeper）→ 冒烟测试
- 包内声明 `"os": ["linux"]`，不限 CPU 架构
- isolate 路径解析顺序：`judge()` 的 `isolateBin` 选项 → 环境变量 `JUDGER_ISOLATE_BIN` → `PATH` 中的 `isolate`。isolate 装在非标准路径时：

```ts
const result = await judge(task, { isolateBin: "/opt/isolate/bin/isolate" });
```

## 使用

```ts
import { judge, type Task } from "@mrthanlon/judger";

const task: Task = {
  language: "cpp",
  code: `#include <bits/stdc++.h>
using namespace std;
int main() { int a, b; cin >> a >> b; cout << a + b << "\\n"; }`,
  problem: {
    testcaseDir: "testcases/a-plus-b", // 1.in/1.out, 2.in/2.out ...
    timeLimit: 2,
    memoryLimit: 128,
  },
};

const result = await judge(task);
console.log(result.verdict, result.time, result.memory, result.testcases);
```

## 命令行（CLI）

安装后可直接使用 `judger` 命令（在仓库内开发时用 `node packages/judger/dist/cli.js`）：

```bash
judger check                         # 检查 isolate 环境
judger judge sol.cpp                 # 默认语言按扩展名推断，默认用例目录为源文件同级的 testcases/
judger judge sol.cpp --tests testcases --time 1 --memory 256
judger judge sol.cpp --checker checker.cpp     # 自定义 checker（语言按扩展名推断）
judger judge sol.cpp --json --verbose          # JSON / 逐测试点输出
```

`judge` 选项：`-l/--lang`、`-t/--tests`、`--time`（秒）、`--memory`（MB）、`--checker`、`--checker-lang`、`--isolate-bin`、`--stop-on-first-failure`、`--json`、`--verbose`。
全部通过退出码为 0，存在非 AC 测试点为 1，参数/运行错误为 2。

### 类型（`src/types.ts`）

- `Task { language, code, problem }`：`language` 为 `c | cpp | js | ts | rust | python`，`code` 是完整的 stdin/stdout 程序
- `Problem { testcaseDir, timeLimit, memoryLimit, checker? }`
  - `testcaseDir`：测试用例目录（绝对路径，或相对 `judge` 的 `baseDir`）
  - `timeLimit`（秒，整进程 CPU 时间）、`memoryLimit`（MB，全程生效）
  - `checker?: { language, code }`：可选的自定义 checker（见下文）
- `Checker { language: LanguageId, code: string }`：`code` 只包含 checker 函数实现

### 测试用例目录契约

- `*.in` 输入 + `*.out` 期望输出；提供 `checker` 时忽略 `*.out`（也可以不生成）
- 按文件名自然排序（1, 2, 10...）
- `.in` 始终按**原始字节**读取（可以包含任意二进制）；未提供 `checker` 时 `.out` 按 UTF-8 文本读取用于固定 token 比较

### 判题方式

- **未提供 `checker`**：固定输出检查——stdout 与 `.out` 做空白无关的 token 比较
- **提供 `checker`**：自定义 checker，入口名固定 `check`，签名固定为 `check(input: bytes, output: bytes) -> bool`
  - `input`：`.in` 的原始字节
  - `output`：用户程序 stdout 的原始字节（二进制安全）
  - `true` → AC，`false` → WA；checker 编译/运行失败、超时、内存超限、返回值不是布尔值 → **IE**

各语言 checker 写法：

| 语言 | checker 签名 |
| --- | --- |
| `js` | `function check(input, output) { ... }`（两者均为 `Uint8Array`） |
| `ts` | `function check(input: Uint8Array, output: Uint8Array): boolean { ... }` |
| `python` | `def check(input, output): ...`（两者均为 `bytes`） |
| `rust` | `fn check(input: &[u8], output: &[u8]) -> bool { ... }` |
| `c` | `bool check(const uint8_t *input, size_t inputSize, const uint8_t *output, size_t outputSize) { ... }`（两个缓冲区均为 `size + 1` 字节且以 `'\0'` 结尾，可直接 `sscanf`；内容可含 NUL） |
| `cpp` | `bool check(const std::string &input, const std::string &output) { ... }`（`std::string` 可含 NUL） |

示例（JS checker，允许输出前后有空白）：

```ts
const checker = {
  language: "js" as const,
  code: `function check(input, output) {
  const [a, b] = new TextDecoder().decode(input).trim().split(/\\s+/).map(Number);
  const out = new TextDecoder().decode(output).trim();
  return Number(out) === a + b;
}`,
};
```

**字节传递不经过 JSON / base64**：judge 在 checker 沙箱内写入 `/box/__judger_input__` 与 `/box/__judger_output__` 两个原始字节文件；executor 把 checker 函数包装成一个独立程序（追加语言相关的 `main`），程序读取这两个文件、调用 `check`，并把结果以**单个字节**写入 `/box/__judger_result__`（`0x01` = AC，`0x00` = WA）。详见 `docs/design.md`。

checker 的限制：CPU 5 秒、墙钟 10 秒、内存 256MB、最多 64 进程。只有当用户程序正常退出后才会调用 checker（TLE/MLE/RE 时不调用）。

### 执行器（`src/executors/`）

每种语言实现 `BaseExecutor`，分**预处理**与**执行**两个阶段，均在 isolate 沙箱内运行：

| 语言 | 预处理（沙箱内） | 执行（沙箱内） |
| --- | --- | --- |
| `c` | `gcc -x c -O2 -std=c17` | `./main` |
| `cpp` | `g++ -x c++ -O2 -std=c++17` | `./main` |
| `js` | `node --check` | `node main.js` |
| `ts` | `stripTypeScriptTypes` 语法检查 | `node --experimental-strip-types main.ts` |
| `rust` | `rustc -O --edition=2021` | `./main` |
| `python` | `py_compile` | `python3 main.py` |

自定义 checker 复用同一套执行器：`preprocess` 接收 `checker: true` 时先用 `checker-wrapper.ts` 把函数包装成独立程序（含读取字节文件、调用 `check`、写结果字节的 `main`），再走与普通提交完全相同的编译/运行流程。没有预编译 runner、没有动态库加载、没有 libffi/cJSON/cargo 依赖。

沙箱要点：

- 编译期与执行期都在 isolate 沙箱内进行；用户 `.in` 通过 stdin 管道传入（不落盘），期望 `.out` 只留在宿主内存中用于比较
- 测试用例输入/期望输出都不会被挂载进沙箱；checker 的 `input`/`output` 字节只写入 checker 专属沙箱的 `/box`
- 固定 checker：isolate CPU 上限 = `timeLimit`，wall 上限 = `max(timeLimit*2, timeLimit+1)`，TLE 由 isolate `status: TO` 判定
- 详见 `docs/design.md`

## 测试

```bash
# 在 WSL / Linux 中运行（需要 isolate 已安装）
pnpm judger:test
```

## 目录

- `src/cli.ts` — 命令行入口（`judger judge/check/--version/--help`）
- `src/types.ts` — Task / Problem / Checker
- `src/testcases.ts` — 用例目录加载（`.in` 原始字节）
- `src/checker.ts` — 固定输出比较（token）
- `src/judge.ts` — `judge(task, options?)` 主流程与 verdict 类型
- `src/isolate.ts` — isolate CLI 封装
- `src/executors/` — 六种语言执行器 + `checker-wrapper.ts`（自定义 checker 源码包装）
- `scripts/setup-isolate.sh` — isolate 安装脚本
- `docs/design.md` — 执行器与自定义 checker 设计说明
- `test/judge.test.ts` — vitest 测试
