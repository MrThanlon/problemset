# rust runner

函数题 / 自定义 checker 的 Rust runner 由两部分组成：**cargo 编译的 runner 二进制**与**用户函数编译成的动态库**。二者通过共享的 `enum Value` 接口通信。

## 目录

- `Cargo.toml` / `Cargo.lock`：cargo 项目（edition 2024，依赖 `serde_json` + `libloading`）
- `src/main.rs`：runner 源码——serde_json 解析 stdin → `Value`，libloading 加载 `.so` 调用 `oj_entry`，结果写 `/box/__judger_result__`
- `value.rs`：共享 `enum Value` 接口（无外部依赖，被 runner 与生成的 `export.rs` 双方 `include!`）
- `runner`：`cargo build --release` 产出的二进制（由 `scripts/build-runners.sh` 复制）

## 流程

1. 预处理：用户代码写入 `/box/user.rs`；`glue.ts` 按 `FunctionSignature` 生成 `/box/export.rs`：
   ```rust
   include!("<runner>/rust/value.rs");
   include!("user.rs");

   #[unsafe(no_mangle)]
   pub fn oj_entry(v: Value) -> Value {
       // 解包参数 -> 调用用户函数（原生类型）-> 回包返回值
   }
   ```
   再用 `rustc --edition=2024 --crate-type cdylib -C panic=abort -o libuser.so export.rs` 编译成动态库（编译错误 → CE）。
2. 运行：`runner /box/libuser.so`，stdin 为参数 JSON。
3. `runner` 打印 `START <µs>`（prelude：进程启动 → 调用 `oj_entry` 前，含 serde_json 解析与动态库加载），调用 `oj_entry`，把返回的 `Value` 转回 JSON 写入结果文件。

## 类型映射

| canonical | Rust |
| --- | --- |
| int | i32 |
| long | i64 |
| double | f64 |
| bool | bool |
| string | String |
| T[] | Vec<T>（可任意嵌套） |

## 设计取舍

- 用 `Value` 枚举而非 `extern "C"` + JSON 字符串：用户函数保留原生 Rust 类型（`String` / `Vec<T>`），无需在用户侧拼接 JSON。
- 动态库边界传 Rust ABI 的 `Value`（非 FFI-safe），依赖 runner 与用户库由**同一 rustc** 编译并 `include!` **同一份 `value.rs`**；升级工具链需重新构建 runner。
- `panic=abort`：用户 panic 直接 SIGABRT → RE。
