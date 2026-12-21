# judger

基于 [ioi/isolate](https://github.com/ioi/isolate) 的沙箱代码判题器，提供**编程接口（npm 包 / 库）**（仅支持 **linux amd64**，Windows 下请在 WSL 中运行）。

## 安装（在 WSL / Linux 中执行）

```bash
# 1. 安装本包（Node >= 22.18）
pnpm add @mrthanlon/judger        # 或 npm i @mrthanlon/judger

# 2. 安装 isolate 并编译 runner（首次使用，需 sudo）
#    在 node_modules/@mrthanlon/judger 目录下执行：
bash scripts/setup-isolate.sh    # 拉取/编译/安装 isolate + systemd 服务
bash scripts/build-runners.sh    # 编译 C++/Rust runner 与 cJSON 静态库
```

> 在 problemset 仓库内开发时，可在根目录用 `pnpm judger:setup` 一次完成上述两步。

- `pnpm judger:runners` 可单独重新编译 runner
- isolate 安装细节：拉取 `https://github.com/ioi/isolate` 到 `third_party/isolate` → 编译 → 复制 `isolate` / `isolate-check-environment` 到 `bin/` → `sudo make install`（setuid 二进制、配置、systemd 单元）→ 创建 `isolate` 用户与 subuid/subgid → 启动 `isolate.service`（cgroup keeper）→ 冒烟测试
- 包内声明 `"os": ["linux"]`、`"cpu": ["x64"]`

## 使用

```ts
import { judge, arrayOf, type Task } from "@mrthanlon/judger";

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
  - `kind: "function"`：提交代码只含函数实现，另含 `function: FunctionSignature`（`{ name, params, returnType }`，`name` 指定需实现的函数名）
  - 公共字段：`testcaseDir`、`timeLimit`（秒）、`memoryLimit`（MB，全程生效）、可选 `checker: { language, code }`
- `FunctionSignature`：`{ name: string, params: FunctionParam[], returnType: ValueType }`；`name` 即提交代码必须实现的函数名（如 `solve`），runner 按此名查找并调用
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
| `c` | `gcc -O2 -std=c17` | `./main` | 用户代码单文件编译为 `libuser.so`；`rust/ffi-runner`（libffi）按签名动态调用 |
| `cpp` | `g++ -O2 -std=c++17` | `./main` | 用户代码单文件编译为 `libuser.so`；`cpp/runner`（libffi + ELF 符号发现）按签名动态调用 |
| `js` | `node --check` | `node main.js` | `src/executors/runner/js/runner.js` 用 `new Function` 加载用户代码 |
| `ts` | `stripTypeScriptTypes` 语法检查 | `node main.ts` | `src/executors/runner/ts/runner.js` 先擦除类型再用 `new Function` 加载 |
| `rust` | stdio: `rustc -O --edition=2021`；函数: 生成 `export.rs` → `rustc --edition=2024 --crate-type cdylib` | stdio: `./main`；函数: cargo runner | 用户代码写入 `user.rs`；`export.rs` 用 `include!` 引入用户代码 + 共享 `value.rs`，导出 `oj_entry(Value) -> Value`；cargo runner 用 libloading 加载 `.so` |
| `python` | 源码编译为 `user.pyc` | `python3 main.py` | `src/executors/runner/python/runner.py` 用 `SourcelessFileLoader` 加载字节码 |

`src/executors/runner/` 目录结构：

> 编译阶段 C/C++ 的源码直接通过 stdin 传给编译器（`gcc -x c -`、`g++ -x c++ -`），不落盘源文件；Rust 函数模式把用户代码写入 `user.rs` 与生成的 `export.rs` 一起编译。isolate 的 stdin 也通过管道传入（`IsolateSandbox.run` 不再写临时 stdin 文件）。

```
src/executors/runner/
├── c/        user_prelude.h（强制 include 的常用头文件；函数题不再有独立 runner）
├── cpp/      runner.cpp（libffi runner）、user_prelude.h、runner（编译产物）
├── js/       runner.js（new Function）
├── ts/       runner.js（stripTypeScriptTypes + new Function）
├── rust/     cargo 项目（Cargo.toml + src/main.rs、src/ffi_main.rs、ffi_shim.c + build.rs）、
│             value.rs（Rust 共享接口）、runner（Rust 提交用）、ffi-runner（C 提交用）
├── python/   runner.py（SourcelessFileLoader 加载 .pyc）
└── vendor/cJSON/  cJSON 源码 + libcJSON.a（供 cpp/runner 静态链接）
```

`pnpm judger:runners` 会编译 cJSON 静态库、C++ runner（`-lffi -ldl`），并用 `cargo build --release` 编译两个 Rust runner（`rust/runner` 和 `rust/ffi-runner`）。cargo 依赖从镜像拉取（首次构建需联网，之后走本地缓存）。

各语言函数题/checker 流程：

- **C**：用户源码单文件（`-include user_prelude.h`）经 stdin 交给 `gcc -x c -` 编译为 `libuser.so`，不生成任何 entry/glue。`rust/ffi-runner` 读取 `FunctionSignature` JSON（argv[2]）与参数 JSON（stdin），按 `ScalarType` 构造 libffi 调用描述（数组降为 `T* + int size`，数组返回追加 `int* returnSize`），直接调用用户原生函数，结果写 `/box/__judger_result__`、stdout 只打印 `START <µs>`。零代码生成。
- **C++**：用户源码单文件经 stdin 交给 `g++ -x c++ -` 编译为 `libuser.so`，不生成任何 entry/glue。`cpp/runner` 同样是 C++ 程序，直接读 ELF `.dynsym` 枚举导出符号并用 `abi::__cxa_demangle` 反解，按签名名 + 参数类型匹配（可区分重载）；然后原生构造 `std::string` / `std::vector<T>`，按 Itanium ABI 以对象地址传参、以隐藏 sret 指针接收返回值，经 libffi 调用。`std::string`/`std::vector` 原生类型可直接使用，零代码生成。
- **Rust**：用户代码写入 `user.rs`；`glue.ts` 根据签名生成 `export.rs`，用 `include!` 引入共享 `value.rs`（定义 `enum Value`）与用户代码，导出 `#[unsafe(no_mangle)] pub fn oj_entry(v: Value) -> Value`（解包参数、调用原生类型函数、回包结果）；`rustc --edition=2024 --crate-type cdylib` 编译为 `libuser.so`。cargo 编译的 runner 用 serde_json 解析 stdin 为 `Value`、libloading 加载 `.so` 调用 `oj_entry`，再写结果文件。Rust 侧动态库与 runner 共用同一份 `value.rs`（同 rustc 编译，布局一致）
- **Python**：用户源码先编译为 `user.pyc`，`runner.py` 通过 `SourcelessFileLoader` 加载字节码并调用入口函数；可信引用（json/open/os.write 等）在加载用户代码前捕获

### 函数题约定

- 用户代码只写函数实现，函数名由 `function.name` 指定（如 `solve`，可为任意合法标识符）；参数为位置参数；C 的数组参数按 `T* name, int nameSize` 展开、数组返回值追加 `int* returnSize`（C 不支持嵌套数组）；C++ `vector<T>`、Rust `Vec<T>` 支持任意嵌套数组；Python 原生 `list` 支持嵌套
- runner 在启动时记 `t0`，参数解析/序列化完成、调用用户函数前算出耗时 `prelude`（微秒）并打印 `START <µs>`（此时用户代码尚未运行，因此可信）；函数返回后把返回值 JSON 写入 `/box/__judger_result__`。沙箱记录 isolate 子进程的全程墙钟时长 `elapsed`（spawn→close），**函数耗时 = elapsed - prelude**（含结果序列化、进程退出与 isolate 启动/收尾，实测立即返回约 8–11ms）
- `timeLimit` 限制函数调用耗时：函数题沙箱时间给 `2 × timeLimit`（isolate CPU/wall 均为此值）；用 `elapsed - prelude` 减去序列化耗时后若仍超过 `timeLimit` 判 TLE，跑飞撞到 2× 限制时 `status: TO` 也判 TLE；`memoryLimit` 全程生效
- 测试点结果中 `output` 为返回值 JSON 字符串；函数题额外附带 `stdout`，只包含用户代码自己的打印（runner 的 `START` 行已剔除）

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
