# Runner 设计文档

## 1. 背景与目标

judger 的**函数题**（`kind: "function"`）与**自定义 checker** 需要把用户提交的"函数实现"加载进来、用 JSON 参数调用、再测出函数本身的耗时。早期实现是在 TypeScript 里拼一大段字符串模板（harness）塞进每种语言，难以维护、也无法复用成熟库。

现在改为 **runner 架构**，目标：

- **代码即文件**：每个语言的加载/转换逻辑放在独立源码文件里，不再内嵌在 TS 字符串模板中。
- **零代码生成（C/C++）**：用户代码单文件编译为动态库，runner 用 libffi 按运行时签名直接调用；C++ 通过读 ELF + `abi::__cxa_demangle` 定位重载函数。Rust 仍沿用共享 `enum Value` + 生成 `export.rs` 的方案。
- **成熟 JSON 库**：C++ runner 用 [cJSON](https://github.com/DaveGamble/cJSON)（v1.7.18），Rust runner 用 `serde_json`，不自己写 JSON 解析。
- **编译产物隔离**：用户代码编译为动态库，runner 二进制通过 `dlopen` 加载，runner 与题目/用户代码解耦。
- **单一入口名来源**：函数名由 `FunctionSignature.name` 指定，runner 不硬编码 `solve`。

## 2. 目录结构

```
src/executors/runner/
├── c/user_prelude.h         编译时 -include 的常用头文件（C 函数题无独立 runner）
├── cpp/                     C++ libffi runner
│   ├── runner.cpp           ELF 符号发现 + demangle + libffi 调用
│   ├── runner               编译产物（build-runners.sh 生成）
│   └── user_prelude.h       编译时 -include 的常用头文件
├── js/runner.js             new Function 加载
├── ts/runner.js             先 stripTypeScriptTypes 再 new Function
├── rust/                    cargo 项目（两个二进制）
│   ├── src/main.rs          Rust 提交用：serde_json + libloading + enum Value
│   ├── src/ffi_main.rs      C 提交用：libffi 通用 runner
│   ├── ffi_shim.c / build.rs  libffi 调用的 C 桥接
│   ├── value.rs             共享 `enum Value` 接口（main.rs 与 export.rs 都 include!）
│   ├── runner               cargo build --release 产物（Rust 提交用）
│   └── ffi-runner           cargo build --release 产物（C 提交用）
├── python/runner.py         SourcelessFileLoader 加载 user.pyc
└── vendor/cJSON/            cJSON v1.7.18 源码 + LICENSE + libcJSON.a
```

相关文件：

- `src/runner.ts`：runner 根目录 / 语言目录 / 脚本 / 二进制的路径解析（同时适配 src 与 dist 布局）
- `src/executors/glue.ts`：仅生成 Rust `export.rs`（C/C++ 不再生成 entry）
- `src/executors/{c,cpp,js,ts,rust,python}.ts`：把 runner 挂进沙箱执行流程（argv + dirs + env）
- `scripts/build-runners.sh`：编译 cJSON 静态库、C++ runner 与两个 Rust cargo runner（需在 Linux/WSL 运行）

## 3. 整体调用链

```
judge(task)
  │
  ├─ executor.preprocess()          沙箱内编译/语法检查
  │    ├─ C/C++: 生成 entry + 用户代码 → 单编译单元 → gcc/g++ -shared → libuser.so
  │    ├─ JS/TS: 写入 main.js / main.ts → node --check / stripTypeScriptTypes
  │    ├─ Rust: 写 user.rs + 生成 export.rs（include! value.rs + user.rs）→ rustc --crate-type cdylib → libuser.so
  │    └─ Python: 用户源码 → py_compile → user.pyc
  │
  └─ executor.execute()             沙箱内运行 runner
       ├─ C/C++: runner <libuser.so>              stdin = 参数 JSON
       ├─ JS/TS: node runner.js <code> <name>     stdin = 参数 JSON
       ├─ Rust: cargo-runner <libuser.so>         stdin = 参数 JSON
       └─ Python: python3 runner.py user.pyc name stdin = 参数 JSON
            │
            ├─ runner 启动记 t0；调用用户函数前算 prelude = t1 - t0，stdout 打印 START <µs>
            ├─ 调用用户函数（signature.name）
            ├─ stdout: 仅 START 行 + 用户自己的输出
            └─ 结果 JSON 写入 /box/__judger_result__
                 │
                 └─ judge 读结果文件 + 剔除 START 行；函数耗时 = 沙箱 elapsed - prelude；> timeLimit ? TLE
```

关键点：**runner 与用户代码在沙箱内运行**，runner 二进制/脚本所在目录通过 `--dir` 映射挂载进沙箱（isolate 的 `--dir` 默认只读，需显式 `:rw` 才可写；用户代码/编译产物在可写的 `/box` 内）。

## 4. 统一接口契约

所有 runner 遵守同一份约定，judge 侧与语言无关：

| 项目 | 约定 |
| --- | --- |
| 标准输入 | 位置参数 JSON 数组，如 `[2, 3]` |
| 标准输出 | 仅 `START <µs>` 行（其余是用户代码自己的输出） |
| 结果通道 | 结果 JSON 写入 `/box/__judger_result__`（原始 JSON，无 envelope） |
| `result` | 函数返回值；`undefined`（JS 无返回）序列化为 `null` |
| `START <µs>` | runner 启动到调用用户函数前的耗时（微秒，prelude）；调用前打印，此时用户代码尚未运行 |
| 耗时 | **不汇报总耗时**；judge 用 `沙箱全程墙钟 elapsed - prelude` 计算函数耗时 |
| 入口名 | 来自 `FunctionSignature.name`，由 executor 传给 runner |
| 非法输入 | runner 报错并以非零退出；judge 侧缺 START 行或结果文件缺失/非法判 `RE`（`invalid runner output`） |

judge 侧处理：每轮运行前删除 box 内的 `__judger_result__`；运行后按行从 stdout 找首个 `START <µs>` 并剔除该行（剩余即用户 stdout），从结果文件读取并 `JSON.parse` 返回值；START 缺失或结果文件缺失/非法视为无效输出（`RE`）。`elapsed` 是宿主在 `IsolateSandbox.exec` 中包住 isolate 子进程的墙钟时长（spawn→close）。函数耗时 `= max(0, elapsed - prelude/1e6)`（含结果序列化、进程退出与 isolate 启动/收尾开销，实测立即返回约 8–11ms）。因为全程用「时长」相减、不比较跨进程绝对时间戳，各语言 runner 用各自的单调时钟即可，无需与宿主时钟对齐。

函数题的 `TestcaseResult.stdout` 只包含用户代码自己的打印（`START` 行已剔除，结果走结果文件不再混入 stdout）；`output` 仍是返回值 JSON 字符串。stdio 题不单独设 `stdout`（`output` 即 stdout）。

## 5. C / C++ runner（libffi，零代码生成）

### 5.1 总体结构

C/C++ 函数题**不再生成任何 entry/glue**。用户源码单文件编译为 `libuser.so`，runner 读取 JSON 参数与 `FunctionSignature`，用 libffi 按运行时签名直接调用用户原生函数：

- **C**：复用 Rust 编写的 `rust/ffi-runner`（libffi + serde_json + libloading）。签名由 executor 作为 argv[2] 传入。
- **C++**：独立的 `cpp/runner`（C++ + libffi + cJSON）。runner 自身是 C++ 程序，能原生构造 `std::string` / `std::vector<T>`。

两者都只打印 `START <µs>`，结果写 `/box/__judger_result__`。runner 二进制不含题目相关信息，所有题目共用。

### 5.2 为什么能零代码生成

libffi 支持在运行时根据类型描述构造 `ffi_cif` 并调用 C ABI 函数，因此不需要为每个签名生成包装代码：

- C 函数本身就是 C ABI，符号名即 `FunctionSignature.name`，直接 `dlsym` + `ffi_call`。
- C++ 函数有 mangled 符号名。runner 直接读 ELF `.dynsym` 枚举导出函数，用 `abi::__cxa_demangle` 反解，再按**函数名 + 参数类型**匹配目标符号（可区分 `solve(int,int)` 与 `solve(double,double)` 重载）。`extern "C"` 符号按原名匹配。

### 5.3 源码如何进入编译器

用户源码经 stdin 直接喂给编译器，不落盘，也不与任何生成代码拼接：

```
gcc -x c -O2 -std=c17 -shared -fPIC -include user_prelude.h -o libuser.so - -lm
g++ -x c++ -O2 -std=c++17 -shared -fPIC -include user_prelude.h -o libuser.so -
```

`-include user_prelude.h` 只提供常用头文件（C：`stdio/stdlib/string/stdbool/math/time`；C++：`bits/stdc++.h` + `using namespace std`），不参与 ABI 适配。stdio 模式更简单：`gcc -x c - ... -o main -`。

### 5.4 类型映射、FFI 降级与 ABI 细节

| 规范类型 | C（ffi-runner） | C++（cpp/runner） |
| --- | --- | --- |
| `int` | `int` / `ffi_type_sint32` | `int` / `sint32` |
| `long` | `long long` / `sint64` | `long long` / `sint64` |
| `double` | `double` / `double` | `double` / `double` |
| `bool` | `bool` / `uint8` | `bool` / `uint8` |
| `string` | `const char*` / `pointer` | `std::string` / `pointer`（对象地址） |
| `T[]` | `T* + int size`（不支持嵌套） | `std::vector<T>` / `pointer`（对象地址，可嵌套至 2 维） |

关键 ABI 约定：

- **libffi 参数槽**：`avalue[i]` 必须指向**存放参数值的变量**。对指针参数，必须先有一个指针变量保存对象地址，再把该变量的地址交给 libffi；直接把对象地址当 `avalue[i]` 会读到错误值并导致段错误。
- **C 数组**：参数降为 `T* data, int size`；数组返回追加 `int* returnSize` 出参，runner 按它读回长度。
- **C++ 非平凡类型（Itanium ABI）**：`std::string` / `std::vector<T>` 按值传参实际是**隐式引用**（传对象地址）；非平凡返回值使用**隐藏 sret 指针作为第一个参数**，函数返回该指针。runner 用对齐的 raw buffer 接收，再按具体类型析构。
- **long 精度**：C runner 直接用 `sint64`/`i64`，不经 `double`，避免精度损失。

### 5.5 计时

**runner 只汇报"启动到函数执行前"的耗时（prelude），沙箱用全程墙钟减去它**，全程只做时长相减，不比较跨进程绝对时间戳（各语言时钟无需对齐）：

- **prelude（`START <µs>`）**：runner 启动时记 `t0`；参数解析/序列化完成、调用用户函数前记 `t1`，`prelude = (t1 - t0)` 微秒，打印 `START <µs>`。此时用户代码尚未运行，因此可信。
  - C：`ffi-runner` 入口 `Instant::now()` 为起点；参数解析、符号查找、ffi 参数准备完成后打印 `START`。
  - C++：`cpp/runner` 入口 `clock_gettime(CLOCK_MONOTONIC)`；ELF 符号发现、demangle、C++ 对象构造完成后打印 `START`。用户代码即使覆写 `clock_gettime` 也影响不到 runner 自己的调用（`.so` 以 `RTLD_LOCAL` 加载）。
  - JS/TS：runner 在加载用户代码**之前**捕获 `process.hrtime.bigint`、`process.uptime`、`JSON.stringify`、`fs.writeSync`、`Number` 的引用；用 `uptime()` 把 Node 启动也计入 prelude（`processStart = hrtime() - uptime()`），用户代码 monkey-patch 全局无效。
  - Python：进程启动时刻从 `/proc/self/stat` 的 starttime（CLOCK_BOOTTIME 刻度）取得，prelude = `CLOCK_BOOTTIME now - 进程启动`；`json` / `open` / `os.write` / `time` 等可信引用在加载 `.pyc` 前捕获。
  - Rust：cargo runner 的 `main` 入口 `Instant::now()` 为起点；参数解析（serde_json）与动态库加载（libloading）都在打印 START 之前，prelude 已覆盖。
- **elapsed**：`IsolateSandbox.exec` 在宿主用 `process.hrtime.bigint()` 包住 isolate 子进程（spawn→close）得到的全程墙钟时长（秒）。
- **函数耗时** = `max(0, elapsed - prelude/1e6)`。包含函数返回后的结果序列化、runner 输出、进程退出与 isolate 启动/收尾，实测立即返回函数约 8–11ms。
- **TLE**：函数题沙箱时间给 `2 × timeLimit`（`FUNCTION_TIME_FACTOR = 2`，isolate CPU/wall 均为此值），让进程能跑完并汇报；`funcTime > timeLimit` 判 TLE。若函数跑飞撞到 2× 限制，`status: TO` 同样判 TLE。

为什么不用 isolate 全程 `meta.time`：全程时间包含 runner/解释器启动（JS/TS 的 Node 启动约 25-50ms）与 JSON 开销，会吃掉函数的时间预算；而 runner 直接汇报"总用时"又可被用户代码伪造。prelude + elapsed 方案既排除了启动开销，又让用户代码无法伪造 prelude。

## 6. JS / TS runner

JS/TS 是解释型，无需编译动态库。runner 脚本读用户代码文件，取入口函数并调用。

- **加载**：`new Function(code + ";return " + entryName + ";")()`。
- **入口名校验**：`/^[A-Za-z_$][\w$]*$/`，防止代码注入；非函数则报错退出。
- **TS 处理**：`stripTypeScriptTypes`（`node:module`）先擦除类型，再交给 `new Function`。
- **输出**：stdout 只写 `START <µs>\n`；结果用 `fs.writeFileSync` 写入 `/box/__judger_result__`（`undefined` 结果转为 `null`）。相关引用在加载用户代码前捕获。
- **计时**：调用前用 `hrtime() - processStart` 算出 prelude 微秒并打印 `START <µs>`，见 5.5。

executor 在预处理阶段写入 `main.js` / `main.ts` 并做语法检查；执行阶段把 runner 脚本绝对路径、代码文件名、`signature.name` 作为 argv 传给 node。

## 7. Rust / Python runner

两者 `supportsRunner = true`，stdio 模式不受影响。

### 7.1 Rust：cargo runner + 动态库（共享 `Value` 接口）

runner 是一个 cargo 项目（`src/executors/runner/rust/`，edition 2024，依赖 `serde_json` + `libloading`），在 `pnpm judger:runners` 时 `cargo build --release` 预编译为 `rust/runner`。用户函数单独编译为 cdylib，由 runner 加载运行。

- **共享接口**：`rust/value.rs` 定义 `enum Value { Null, Bool, Int, Float, String, Array }` 及 `as_i32/as_i64/as_f64/as_bool/as_string/as_array` 解包方法。该文件被 runner 的 `src/main.rs` 与生成的 `export.rs` 双方 `include!`，由同一个 rustc 编译 → 内存布局一致，`#[no_mangle]` 的 `oj_entry` 可跨动态库边界传 `Value`（Rust ABI，非 `extern "C"`）。文件不依赖任何外部 crate，因此 `export.rs` 可用裸 `rustc` 编译。
- **生成 export.rs**：`buildRustExport(signature, valuePath)`（`glue.ts`）生成的文件含 `include!("<value.rs>")`、`include!("user.rs")`，以及 `#[unsafe(no_mangle)] pub fn oj_entry(v: Value) -> Value`：解包参数为 `i32/i64/f64/bool/String/Vec<T>`（嵌套数组递归 `.iter().map().collect()`）、调用 `signature.name` 指向的用户函数、把返回值回包成 `Value`。入口名做 `/^[A-Za-z_][A-Za-z0-9_]*$/` 校验，防止注入。
- **编译**：用户代码写入 box 的 `user.rs`，生成的 `export.rs` 写入同目录；`rustc --edition=2024 --crate-type cdylib -C linker=/usr/bin/gcc -C panic=abort -o libuser.so export.rs`；编译错误 → CE。
- **类型映射**：`int→i32`、`long→i64`、`double→f64`、`bool→bool`、`string→String`、`T[]→Vec<T>`（可嵌套）。
- **运行**：runner 从 stdin 读参数 JSON → `serde_json` 解析为 `Value` → `libloading` 加载 `/box/libuser.so`、取 `oj_entry` 符号 → 调用 → 返回值 `Value` 转回 serde_json 写 `/box/__judger_result__`。stdout 只写 `START <µs>`；`panic=abort` 下用户 panic 直接 SIGABRT → RE。

为何用 `Value` 而非 `extern "C"` + JSON 字符串：用户函数保留原生 Rust 类型（`String`/`Vec<T>`），无需在用户侧拼接 JSON；动态库边界只传一个双方共享定义的枚举。代价是 ABI 依赖同一 rustc 版本与同一份 `value.rs`（本 judger 满足）。

### 7.2 Python：预编译字节码 + SourcelessFileLoader

避免字符串拼接 / `exec` 源码：

- 预处理：`py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)` 把用户源码编译为 `user.pyc`（语法错误 → CE）。
- 运行：`python3 runner.py /box/user.pyc <name>`；`importlib.machinery.SourcelessFileLoader` 加载字节码（执行用户顶层代码），`getattr(mod, name)(*args)` 调用入口。
- 用户顶层代码可 monkey-patch 全局，runner 在加载前捕获 `json.dumps/loads`、`open`、`os.write`、`time` 等引用。
- 返回值经 `json.dumps(..., allow_nan=False)` 序列化（`NaN/Inf` → `null`）；stdout 只写 `START <µs>`；结果写入 `/box/__judger_result__`。

两者与其他语言共用同一份契约：stdin 参数 JSON、stdout `START <µs>` 行、结果写入 `/box/__judger_result__`、`signature.name` 入口名。

## 8. 构建与打包

`scripts/build-runners.sh`（`pnpm judger:runners`，也包含在 `pnpm judger:setup` 中）：

1. 编译 `vendor/cJSON/cJSON.c` → `libcJSON.a`（供 C++ runner 静态链接）
2. 编译 `cpp/runner.cpp` → `cpp/runner`（链接 `-lffi -ldl`）
3. `cargo build --release --manifest-path rust/Cargo.toml`：先由 `build.rs` 用 gcc 编译 `ffi_shim.c` 为静态库，再产出 `oj-rust-runner`（→ `rust/runner`）与 `oj-ffi-runner`（→ `rust/ffi-runner`）。首次需联网拉 `serde_json`/`libloading`，依赖按 `Cargo.lock` 锁定；cargo 缓存放 `.cargo-target/`，不进源码树/dist

C 函数题复用 `rust/ffi-runner`，不再编译独立 C runner。JS/TS runner 是纯脚本，无需构建。脚本要求在 Linux（WSL）运行，检查 `gcc`/`g++`/`cargo`/`libffi` 存在。

打包：`tsdown.config.ts` 通过 `copy` 只把**运行时需要的文件**复制到 `dist/executors/runner/`（`package.json` 的 `files` 包含 `dist`）：

- 可执行程序 / 脚本：`cpp/runner`、`rust/runner`、`rust/ffi-runner`、`js/runner.js`、`ts/runner.js`、`python/runner.py`
- 编译用户提交所需的依赖：`c/user_prelude.h`、`cpp/user_prelude.h`、Rust 的 `value.rs`（生成 `export.rs` 时 `include!`）

runner 自身的源码（`runner.cpp`、Rust `Cargo.toml`/`Cargo.lock`/`src/*.rs`/`ffi_shim.c`）与各目录的 `README.md` 不进 dist。`src/runner.ts` 的路径解析同时兼容 `src/` 与 `dist/` 布局；裁剪后已用 dist 产物验证六语言函数题与 Rust 嵌套数组全部 AC。

## 9. 沙箱集成要点

- 编译期与执行期都在 isolate 沙箱内进行。
- runner 二进制 / 脚本、prelude 头文件通过 `--dir` 挂载进沙箱（`dirs: [root]`）；`--dir` 默认**只读**（可写需显式 `:rw`），只有 `/box` 可写。C++ runner 静态链接 cJSON，不再需要把 cJSON 头文件/静态库挂进沙箱。
- 编译器需要 `--dir=/usr` 与 `PATH` 环境变量；node 需要其运行时目录与 64 进程上限。
- stdio 模式：isolate CPU 上限 = `timeLimit`、wall 上限 = `max(timeLimit*2, timeLimit+1)`；TLE 由 isolate 的 `status: TO` 判定，耗时取 `meta.time`。
- 函数模式：isolate CPU 上限 = wall 上限 = `2 × timeLimit`（`FUNCTION_TIME_FACTOR = 2`）；TLE 由 `elapsed - prelude/1e6 > timeLimit` 判定（撞到 isolate 限制时 `status: TO` 也判 TLE），耗时取该差值。
- 函数耗时是单调墙钟差值（非 CPU 时间），函数内 `sleep` 也会计入；`memoryLimit` 仍由 isolate 全程统计。

### 9.1 测试用例隔离（防作弊）

**测试用例的输入与期望输出都不会被放进沙箱**：

- `judge()` 在**宿主进程**读取 `testcaseDir`（`loadTestcases`），期望输出只保留在宿主内存中用于比对，从不写入 box，也不挂载 `testcaseDir`。
- 输入通过 stdin **管道**传给沙箱内程序（不落盘为文件）；程序只能顺序读取当前用例输入。
- 沙箱内可见的只有 `/box`（可写，含编译产物）、`/usr` 与 runner 根目录（只读）等挂载项；宿主 `/tmp` 不映射——沙箱内的 `/tmp` 是全新空目录。
- `/proc` 也是沙箱内的隔离视图，`/proc/1/root`、`/proc/self/root` 都指向沙箱根，无法借此访问宿主文件。

因此无论运行期读文件（C `fopen`、Rust `std::fs`、JS `fs.readFileSync`）还是**编译期**读文件（Rust `include_str!` / `include_bytes!` / `include!`、C `#include`），都读不到用例文件。实测（testcaseDir 在宿主 `/tmp/leak-probe`）：

| 攻击方式 | 结果 |
| --- | --- |
| Rust `std::fs::read_to_string("/tmp/leak-probe/1.out")` | 读不到，输出为空 |
| Rust `include_str!("/tmp/leak-probe/1.out")`（编译期） | CE：`couldn't read ... No such file or directory` |
| Rust `include_str!("../../tmp/...")`（相对路径） | CE：`cannot resolve relative path in non-file source <anon>`（源码来自 stdin） |
| C `fopen("/tmp/leak-probe/1.out")` | 读不到（NOFILE） |
| C `fopen("/proc/1/root/tmp/leak-probe/1.out")` | 读不到（NOFILE） |

**约束**：`testcaseDir` 不要放在沙箱已挂载的目录之下（`/usr`、runner 根目录、node 运行时目录），否则会被一并映射进沙箱。常规放在独立目录（如 `/tmp` 之外的专用路径或项目目录）即可，宿主 `/tmp` 本身不映射。

## 10. 扩展新语言 runner 的清单

1. 在 `src/executors/runner/<lang>/` 放 runner 源码（和需要的 vendor 依赖）；如需编译，加入 `build-runners.sh`。
2. 实现 stdin 读参数 JSON、按 `signature.name` 取函数；启动时记 `t0`，调用用户函数前打印 `START <µs>`（prelude），函数返回后把结果 JSON 写入 `/box/__judger_result__`。
3. 在 `src/executors/<lang>.ts` 把 `supportsRunner = true`，预处理阶段产出可执行程序，执行阶段把 runner 与 `signature.name` 挂进沙箱（参照 `js.ts` 的 argv 传法）。
4. 在 `src/runner.ts` 增加该语言的目录/脚本解析（如需要）。
5. 补测试：函数题、数组参数/返回值、自定义函数名、TLE、自定义 checker。

## 11. 已知限制

- C 不支持嵌套数组（参数与返回值都只支持一层 `T[]`）；C++ libffi runner 支持至多 2 维嵌套 `std::vector<std::vector<T>>`，更深维度会报 CE。
- C++ 函数符号通过 ELF `.dynsym` + `abi::__cxa_demangle` 匹配，依赖 libstdc++ 的 mangling 规则；`extern "C"` 符号按原名匹配（无法校验参数类型）。重载按规范化后的参数类型区分。
- C/C++ 的 runner 二进制是 Linux amd64 平台构建，随包发布；换平台需重新构建。
- Rust 动态库与 runner 跨边界传 `Value`（Rust ABI）依赖同一 rustc 版本与同一份 `value.rs`；升级工具链需重新 `cargo build --release` 编译 runner，并用新 rustc 重编用户库。
- Rust runner 与用户库都做进程内动态库加载，用户代码与 runner 同权限；恶意用户可伪造 `oj_entry` 之外的符号或直接写结果文件（同进程同权限，属独立安全边界问题）。
- 函数耗时 = `elapsed - prelude`，是墙钟时长差值，包含结果序列化、进程退出与 isolate 启动/收尾开销（立即返回函数实测约 8–11ms），不含 runner/解释器启动开销。
- 结果走 `/box/__judger_result__` 文件，stdout 只含 `START` 行与用户输出；上报的 `stdout` 会剔除 `START` 行。恶意用户代码理论上仍可写结果文件或伪造 `START` 行（同进程同权限，属独立的安全边界问题）。
