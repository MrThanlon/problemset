# rust runner (TBD)

函数题 / 自定义 checker 的 Rust runner 加载方案待定（尚未实现）。

- stdio 模式不受影响（直接 `rustc` 编译整个程序后运行）。
- 函数题 / checker 使用 `language: "rust"` 时，`judge()` 会返回 `IE` 并提示 runner 未实现。
