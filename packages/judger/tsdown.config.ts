import { defineConfig } from "tsdown";

// Only files needed at *judge runtime* are copied into dist. Runner source
// (runner.c/.cpp, Rust Cargo sources) and READMEs stay in src/ and are not
// shipped: the compiled binaries/scripts are enough to execute.
//
// Function-mode C/C++ submissions are compiled as a single self-contained
// shared library; no glue headers or cJSON are compiled into user code, so
// they are no longer copied. Rust still needs value.rs because the generated
// export.rs include!s it.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  outDir: "dist",
  dts: true,
  sourcemap: true,
  clean: true,
  fixedExtension: false,
  copy: [
    // C function mode uses the Rust libffi runner below; no C runner binary.
    // user_prelude.h is force-included when compiling user submissions.
    {
      from: "src/executors/runner/c/user_prelude.h",
      to: "dist/executors/runner/c",
      flatten: true,
    },
    // C++: standalone libffi runner (cJSON statically linked into the binary).
    {
      from: [
        "src/executors/runner/cpp/runner",
        "src/executors/runner/cpp/user_prelude.h",
      ],
      to: "dist/executors/runner/cpp",
      flatten: true,
    },
    // JS / TS / Python: plain scripts.
    {
      from: "src/executors/runner/js/runner.js",
      to: "dist/executors/runner/js",
      flatten: true,
    },
    {
      from: "src/executors/runner/ts/runner.js",
      to: "dist/executors/runner/ts",
      flatten: true,
    },
    {
      from: "src/executors/runner/python/runner.py",
      to: "dist/executors/runner/python",
      flatten: true,
    },
    // Rust: `runner` is the Value-based runner for Rust submissions;
    // `ffi-runner` is the libffi runner used by C submissions; `value.rs`
    // is include!'d by generated `export.rs` for Rust submissions.
    {
      from: [
        "src/executors/runner/rust/runner",
        "src/executors/runner/rust/ffi-runner",
        "src/executors/runner/rust/value.rs",
      ],
      to: "dist/executors/runner/rust",
      flatten: true,
    },
  ],
});
