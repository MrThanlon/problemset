# judger

基于 [ioi/isolate](https://github.com/ioi/isolate) 的沙箱代码判题器，提供**编程接口（npm 包 / 库）**（仅支持 **linux amd64**，Windows 下请在 WSL 中运行）。

## 安装（在 WSL / Linux 中执行）

```bash
pnpm judger:setup
# = 1) bash packages/judger/scripts/setup-isolate.sh  （拉取/编译/安装 isolate + systemd 服务）
#   2) bash packages/judger/scripts/build-runners.sh  （编译 C/C++ runner 与 cJSON 静态库）
```

- `pnpm judger:runners` 可单独重新编译 runner
- isolate 安装细节：拉取 `https://github.com/ioi/isolate` 到 `third_party/isolate` → 编译 → 复制 `isolate` / `isolate-check-environment` 到 `bin/` → `sudo make install`（setuid 二进制、配置、systemd 单元）→ 创建 `isolate` 用户与 subuid/subgid → 启动 `isolate.service`（cgroup keeper）→ 冒烟测试
- 包内声明 `"os": ["linux"]`、`"cpu": ["x64"]`

## 使用

```ts
import { judge, arrayOf, type Task } from "judger";

const task: Task = {
  language: "cpp",
  code: `#include <bits/stdc++.h>
using namespace std;
int main() { int a, b; cin >> a >> b; cout << a + b << "\\n"; }`,
  problem: {
    kind: "stdio",
    testcaseDir: "testcases/a-plus-b", // 1.in/1.out, 2.in/2.out ...
    timeLimit: 2,
    memoryLimit: 128,
  },
};

const result = await judge(task);
console.log(result.verdict, result.time, result.memory, result.testcases);
```

### 类型（`src/types.ts`）

- `Task { language, code, problem }`
- `Problem = StdioProblem | FunctionProblem`
  - `kind: "stdio"`：完整程序，标准输入输出
  - `kind: "function"`：提交代码只含函数实现 `solve(...)`，另含 `function: FunctionSignature`
  - 公共字段：`testcaseDir`、`timeLimit`（秒）、`memoryLimit`（MB，全程生效）、可选 `checker: { language, code }`
- `ValueType`：`ScalarType`（`int | long | double | bool | string`）或 `{ type: "array", element: ValueType }`（任意维度、元素同质），用 `arrayOf()` 构造

### 测试用例目录契约

- `stdio`：`*.in` 输入 + `*.out` 期望输出；提供 `checker` 时忽略 `*.out`
- `function`：`*.json`，内容 `{ "args": [...], "expected": ... }`（`args` 为位置参数数组）；提供 `checker` 时忽略 `expected`
- 按文件名自然排序（1, 2, 10...）；`loadTestcases(problem, baseDir?)` 负责加载并校验参数/期望值类型

### 判题方式

- 未提供 `checker`：固定输出检查（stdio 按 token 比较；function 按 JSON 深比较）
- 提供 `checker`：自定义 checker 函数，固定签名 `check(input: string, output: string) -> bool`（`true` → AC，`false` → WA；checker 自身失败 → IE）
  - stdio：`input` 为原始 stdin，`output` 为程序 stdout
  - function：`input` 为用例 JSON 字符串，`output` 为返回值 JSON 字符串

### 执行器与 runner（`src/executors/`、`src/executors/runner/`）

每种语言实现 `BaseExecutor`，分**预处理**与**执行**两个阶段，均在 isolate 沙箱内运行：

| 语言 | 预处理（沙箱内） | 执行（沙箱内） | 函数题 / checker 加载方式 |
| --- | --- | --- | --- |
| `c` | `gcc -O2 -std=c17` | `./main` | 用户代码 + 生成 entry 编译为 `libuser.so`；`src/executors/runner/c/runner` 用 `dlopen` 加载 |
| `cpp` | `g++ -O2 -std=c++17` | `./main` | 同上；`src/executors/runner/cpp/runner` 用 `dlopen` 加载 |
| `js` | `node --check` | `node main.js` | `src/executors/runner/js/runner.js` 用 `new Function` 加载用户代码 |
| `ts` | `stripTypeScriptTypes` 语法检查 | `node main.ts` | `src/executors/runner/ts/runner.js` 先擦除类型再用 `new Function` 加载 |
| `rust` | `rustc -O --edition=2021` | `./main` | **待定**（stdio 可用；function/checker 返回 IE） |
| `python` | `python3 -m py_compile` | `python3 main.py` | **待定**（stdio 可用；function/checker 返回 IE） |

`src/executors/runner/` 目录结构（每个语言一个目录，C/C++ 分别编译）：

> 编译阶段 C/C++/Rust 的源码直接通过 stdin 传给编译器（`gcc -x c -`、`g++ -x c++ -`、`rustc -`），不落盘源文件；函数题把生成的 entry 与用户代码合并为单个编译单元后从 stdin 编译。isolate 的 stdin 也通过管道传入（`IsolateSandbox.run` 不再写临时 stdin 文件）。

```
src/executors/runner/
├── c/        runner.c（dlopen + cJSON 封装 envelope）、glue.h、user_prelude.h、runner（编译产物）
├── cpp/      runner.cpp（dlopen + cJSON）、glue.hpp、user_prelude.h、runner（编译产物）
├── js/       runner.js（new Function）
├── ts/       runner.js（stripTypeScriptTypes + new Function）
├── rust/     README.md（待定）
├── python/   README.md（待定）
└── vendor/cJSON/  cJSON 源码 + libcJSON.a（C/C++ 共用）
```

C/C++ 函数题/checker 流程：
1. 根据 `FunctionSignature` 生成极小的 entry 代码（只做类型适配，JSON 处理全部在 `glue.h` / `glue.hpp`，使用 cJSON），与用户代码拼成一个编译单元（`-include user_prelude.h` 提供常用头文件 / `using namespace std`）
2. 拼接后的源码通过 stdin 直接交给 `gcc -x c -` / `g++ -x c++ -` 编译为 `libuser.so`（不写源码文件到磁盘），导出 `judger_solve(args_json, &elapsed_sec)`；函数计时在 entry 内完成
4. 通用 runner 二进制 `dlopen` 该库、调用 `judger_solve`，用 cJSON 组装并输出 `{"result": ..., "time": ...}`

### 函数题约定

- 用户代码只写函数实现，函数名固定 `solve`；参数为位置参数；C 的数组参数按 `T* name, int nameSize` 展开、数组返回值追加 `int* returnSize`（C 不支持嵌套数组）；C++ 支持 `vector<T>` 任意嵌套
- runner 输出 `{"result": <返回值>, "time": <秒>}`（`time` 仅包含函数调用耗时）
- `timeLimit` 只限制函数调用；isolate 的 CPU 限制放宽 `+1s`（覆盖 JSON/runner 开销）；`memoryLimit` 全程生效

## 测试

```bash
# 在 WSL 中运行（需要 isolate 与 runner 已构建）
pnpm judger:runners
pnpm judger:test
```

## 目录

- `src/types.ts` — Task / Problem / Checker / FunctionSignature / ValueType
- `src/valueType.ts` — 类型描述与同质数组严格校验
- `src/testcases.ts` — 用例目录加载与校验
- `src/checker.ts` — 固定输出比较（token / JSON）
- `src/judge.ts` — `judge(task, options?)` 主流程与 verdict 类型
- `src/isolate.ts` — isolate CLI 封装
- `src/runner.ts` — runner 目录 / 脚本 / 二进制路径解析
- `src/executors/` — 六种语言执行器 + entry 生成（`glue.ts`）+ 各语言 runner 源码（`src/executors/runner/`，含 cJSON vendor）
- `scripts/setup-isolate.sh`、`scripts/build-runners.sh`
- `test/judge.test.ts` — vitest 测试
