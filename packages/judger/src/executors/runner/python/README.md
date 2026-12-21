# python runner

函数题 / 自定义 checker 的 Python runner 通过**预编译字节码**加载用户代码，避免字符串拼接 / `exec` 源码。

## 流程

1. 预处理：`python3 -c "py_compile.compile(...)"` 把用户提交的源码编译为 `user.pyc`（语法错误 → CE）。
2. 运行：`python3 <runner.py> /box/user.pyc <entry>`：
   - 从 stdin 读参数 JSON；
   - `SourcelessFileLoader` 加载 `.pyc`（执行用户顶层代码）；
   - 调用 `getattr(mod, entry)(*args)`；
   - stdout 只打印一行 `START <µs>`（runner 启动 → 调用用户函数前的 prelude）；
   - 结果 JSON 写入 `/box/__judger_result__`。

## 可信引用

用户顶层代码在加载 `.pyc` 时执行，可能 monkey-patch 全局。runner 在加载前捕获 `json.dumps` / `open` / `os.write` / `time` 等引用，用捕获的引用完成计时、输出与结果落盘。

## 计时

进程启动时刻来自 `/proc/self/stat` 的 starttime（CLOCK_BOOTTIME 刻度），prelude = `CLOCK_BOOTTIME now - 进程启动`。`elapsed`（judge 侧 isolate 子进程墙钟）减去 prelude 得到函数耗时；无需与宿主时钟对齐。

## 类型映射

Python 侧不做显式类型检查：JSON 解析后的原生 `int/float/bool/str/list` 直接传给函数，返回值经 `json.dumps` 序列化（`NaN/Inf` → `null`）。
