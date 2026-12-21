#!/usr/bin/env bash
# Build the native runners used by function-mode judging.
# Must be run on Linux (WSL); js / ts runners are plain scripts and need no build.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(dirname "$SCRIPT_DIR")"
RUNNER_DIR="$PKG_DIR/src/executors/runner"
VENDOR_DIR="$RUNNER_DIR/vendor/cJSON"

[ "$(uname -s)" = "Linux" ] || { echo "build-runners.sh must run on Linux (WSL)" >&2; exit 1; }
command -v gcc >/dev/null 2>&1 || { echo "gcc is required" >&2; exit 1; }
command -v g++ >/dev/null 2>&1 || { echo "g++ is required" >&2; exit 1; }
command -v cargo >/dev/null 2>&1 || { echo "cargo is required" >&2; exit 1; }
ldconfig -p 2>/dev/null | grep -q libffi.so || { echo "libffi is required" >&2; exit 1; }

echo "[build-runners] building cJSON static library"
gcc -O2 -std=c17 -c "$VENDOR_DIR/cJSON.c" -I "$VENDOR_DIR" -o "$VENDOR_DIR/cJSON.o"
ar rcs "$VENDOR_DIR/libcJSON.a" "$VENDOR_DIR/cJSON.o"
rm -f "$VENDOR_DIR/cJSON.o"

# C function submissions are compiled as a single .so and executed by the
# Rust libffi runner (`rust/ffi-runner`), so there is no separate C runner.

echo "[build-runners] building C++ runner (libffi + ELF symbol discovery)"
g++ -O2 -std=c++17 -Wall -Wextra -I "$VENDOR_DIR" \
  -o "$RUNNER_DIR/cpp/runner" "$RUNNER_DIR/cpp/runner.cpp" "$VENDOR_DIR/libcJSON.a" \
  -lffi -ldl

echo "[build-runners] building Rust runners (cargo)"
# Keep cargo's build cache out of the package tree (dist copies the runner dir).
CARGO_TARGET_DIR="$PKG_DIR/.cargo-target" \
  cargo build --release --manifest-path "$RUNNER_DIR/rust/Cargo.toml"
cp "$PKG_DIR/.cargo-target/release/oj-rust-runner" "$RUNNER_DIR/rust/runner"
cp "$PKG_DIR/.cargo-target/release/oj-ffi-runner" "$RUNNER_DIR/rust/ffi-runner"

echo "[build-runners] done"
