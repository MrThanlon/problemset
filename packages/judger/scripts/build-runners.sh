#!/usr/bin/env bash
# Build the native (C / C++) runners and the shared cJSON static library.
# Must be run on Linux (WSL); js / ts runners are plain scripts and need no build.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(dirname "$SCRIPT_DIR")"
RUNNER_DIR="$PKG_DIR/src/executors/runner"
VENDOR_DIR="$RUNNER_DIR/vendor/cJSON"

[ "$(uname -s)" = "Linux" ] || { echo "build-runners.sh must run on Linux (WSL)" >&2; exit 1; }
command -v gcc >/dev/null 2>&1 || { echo "gcc is required" >&2; exit 1; }
command -v g++ >/dev/null 2>&1 || { echo "g++ is required" >&2; exit 1; }

echo "[build-runners] building cJSON static library"
gcc -O2 -std=c17 -c "$VENDOR_DIR/cJSON.c" -I "$VENDOR_DIR" -o "$VENDOR_DIR/cJSON.o"
ar rcs "$VENDOR_DIR/libcJSON.a" "$VENDOR_DIR/cJSON.o"
rm -f "$VENDOR_DIR/cJSON.o"

echo "[build-runners] building C runner"
gcc -O2 -std=c17 -Wall -Wextra -I "$VENDOR_DIR" \
  -o "$RUNNER_DIR/c/runner" "$RUNNER_DIR/c/runner.c" "$VENDOR_DIR/libcJSON.a" -ldl -lm

echo "[build-runners] building C++ runner"
g++ -O2 -std=c++17 -Wall -Wextra -I "$VENDOR_DIR" \
  -o "$RUNNER_DIR/cpp/runner" "$RUNNER_DIR/cpp/runner.cpp" "$VENDOR_DIR/libcJSON.a" -ldl

echo "[build-runners] done"
