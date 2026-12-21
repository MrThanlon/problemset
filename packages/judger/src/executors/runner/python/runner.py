import importlib.machinery
import importlib.util
import json
import math
import os
import sys
import time

# Capture trusted references before user code is loaded (user top-level code
# runs when the bytecode module is executed and could monkey-patch globals).
_dumps = json.dumps
_loads = json.loads
_open = open
_os_write = os.write
_isfinite = math.isfinite
_perf_ns = time.perf_counter_ns
_clock_boot_ns = getattr(time, "clock_gettime_ns", None)
_CLOCK_BOOTTIME = getattr(time, "CLOCK_BOOTTIME", None)


def _process_start_boot_ns():
    """Best-effort process start time (CLOCK_BOOTTIME ns, tick granularity)."""
    try:
        clk = os.sysconf("SC_CLK_TCK")
        with _open("/proc/self/stat", "rb") as f:
            data = f.read().decode("ascii", "replace")
        rest = data[data.rfind(")") + 2 :].split()
        start_ticks = int(rest[19])
        return start_ticks * 1_000_000_000 // clk
    except Exception:
        return None


def _sanitize(v):
    if isinstance(v, float):
        return v if _isfinite(v) else None
    if isinstance(v, (list, tuple)):
        return [_sanitize(x) for x in v]
    return v


def main():
    start_boot = _process_start_boot_ns()
    t0 = _perf_ns()

    code_file = sys.argv[1]
    entry_name = sys.argv[2] if len(sys.argv) > 2 else "solve"

    args = _loads(sys.stdin.read())

    # Load the precompiled bytecode module (executes user top-level code).
    loader = importlib.machinery.SourcelessFileLoader("user", code_file)
    spec = importlib.util.spec_from_loader("user", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)

    fn = getattr(mod, entry_name)
    if not callable(fn):
        raise TypeError("entry %r is not callable" % (entry_name,))

    if start_boot is not None and _clock_boot_ns is not None and _CLOCK_BOOTTIME is not None:
        prelude_us = (_clock_boot_ns(_CLOCK_BOOTTIME) - start_boot) // 1000
    else:
        prelude_us = (_perf_ns() - t0) // 1000
    if prelude_us < 0:
        prelude_us = 0
    _os_write(1, ("START %d\n" % prelude_us).encode())

    result = fn(*args)
    out = _dumps(_sanitize(result), allow_nan=False, separators=(",", ":"))
    with _open("/box/__judger_result__", "w", encoding="utf-8") as f:
        f.write(out)


if __name__ == "__main__":
    main()
