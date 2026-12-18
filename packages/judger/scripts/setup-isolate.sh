#!/usr/bin/env bash
# Fetch, build and install ioi/isolate (https://github.com/ioi/isolate)
# on Linux amd64, then enable its cgroup keeper service and smoke test it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PKG_DIR/third_party/isolate"
REPO_URL="https://github.com/ioi/isolate.git"
PREFIX="/usr/local"

log()  { printf '\033[1;34m[setup-isolate]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[setup-isolate] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# 1. Platform check
[ "$(uname -s)" = "Linux" ] || fail "isolate requires Linux (detected: $(uname -s)); run this inside WSL/Linux."
[ "$(uname -m)" = "x86_64" ] || fail "this setup targets linux amd64 (detected: $(uname -m))."
command -v git >/dev/null 2>&1 || fail "git is required"
command -v make >/dev/null 2>&1 || fail "make is required"
command -v gcc >/dev/null 2>&1 || fail "gcc is required"
command -v sudo >/dev/null 2>&1 || fail "sudo is required (isolate installs as a setuid-root binary)"

# 2. Build dependencies (Debian/Ubuntu)
missing=()
[ -f /usr/include/sys/capability.h ] || missing+=(libcap-dev)
[ -f /usr/include/seccomp.h ] || missing+=(libseccomp-dev)
command -v pkg-config >/dev/null 2>&1 || missing+=(pkg-config)
if ! pkg-config --exists libsystemd 2>/dev/null; then
  missing+=(libsystemd-dev)
fi
if [ "${#missing[@]}" -gt 0 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    log "installing build dependencies: ${missing[*]}"
    sudo apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
  else
    fail "missing build dependencies: ${missing[*]} (install them with your package manager)"
  fi
fi

# 3. Fetch isolate sources
mkdir -p "$PKG_DIR/third_party"
if [ -d "$SRC_DIR/.git" ]; then
  log "updating isolate sources in $SRC_DIR"
  git -C "$SRC_DIR" fetch --depth 1 origin master
  git -C "$SRC_DIR" reset --hard FETCH_HEAD
else
  log "cloning $REPO_URL"
  rm -rf "$SRC_DIR"
  git clone --depth 1 "$REPO_URL" "$SRC_DIR"
fi
ISOLATE_COMMIT="$(git -C "$SRC_DIR" rev-parse --short HEAD)"

# 4. Build (binaries + config + systemd units; docs are skipped on purpose)
log "building isolate @ $ISOLATE_COMMIT"
make -C "$SRC_DIR" -j"$(nproc)" \
  isolate isolate-check-environment isolate-cg-keeper \
  default.cf systemd/isolate.service

# 5. Bundle built binaries into the package (shipped via package.json "files": ["bin"])
log "copying isolate binaries into $PKG_DIR/bin"
mkdir -p "$PKG_DIR/bin"
install -m 755 "$SRC_DIR/isolate" "$PKG_DIR/bin/isolate"
install -m 755 "$SRC_DIR/isolate-check-environment" "$PKG_DIR/bin/isolate-check-environment"

# 6. Install setuid binary, config and systemd units
log "installing isolate into $PREFIX (sudo)"
sudo make -C "$SRC_DIR" install

# 7. Sandbox user + subuid/subgid block referenced by default.cf (subid_user = isolate)
if ! id isolate >/dev/null 2>&1; then
  log "creating system user 'isolate'"
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin isolate
fi
grep -q '^isolate:' /etc/subuid || sudo usermod --add-subuids 60000-60999 isolate
grep -q '^isolate:' /etc/subgid || sudo usermod --add-subgids 60000-60999 isolate

# 8. Start the cgroup keeper service (required for --cg)
if [ -d /run/systemd/system ]; then
  log "enabling isolate.service (systemd cgroup keeper)"
  sudo systemctl daemon-reload
  sudo systemctl enable --now isolate.service
else
  log "WARNING: systemd not detected; isolate.service was not started (--cg may not work)"
fi

# 9. Smoke test: init a sandbox, run echo inside it, clean up
log "running smoke test"
isolate --version
isolate --init --cg --box-id=0 >/dev/null
OUT="$(isolate --run --cg --box-id=0 --processes=1 --time=1 --wall-time=2 --cg-mem=65536 -- /bin/echo isolate-ok 2>/dev/null || true)"
isolate --cleanup --cg --box-id=0 >/dev/null 2>&1 || true
[ "$OUT" = "isolate-ok" ] || fail "smoke test failed (got: '$OUT')"

log "isolate is ready: $(isolate --version | head -1) (commit $ISOLATE_COMMIT)"
