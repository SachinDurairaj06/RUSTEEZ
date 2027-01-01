"""Runs one benchmark variant in a fresh process: original or compiled. Last stdout line is JSON."""
import importlib
import json
import math
import os
import sys
import time


def peak_kb():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
                (n, ctypes.c_size_t) for n in ("peak", "rss", "a", "b", "c", "d", "pagefile", "peak_pagefile")]

        c = Counters()
        c.cb = ctypes.sizeof(c)
        k = ctypes.WinDLL("kernel32")
        k.GetCurrentProcess.restype = wintypes.HANDLE
        k.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
        k.K32GetProcessMemoryInfo(k.GetCurrentProcess(), ctypes.byref(c), c.cb)
        return c.peak // 1024
    import resource
    v = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return v // 1024 if sys.platform == "darwin" else v


def differs(a, b, path="result"):
    """First difference between two results, or None. Floats may differ by rounding in the last bits."""
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return None if a == b or math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-12) or (a != a and b != b) else f"{path}: {a!r} != {b!r}"
    if isinstance(a, dict) and isinstance(b, dict):
        if list(a) != list(b):
            return f"{path}: keys or their order differ"
        return next((d for k in a if (d := differs(a[k], b[k], f"{path}[{k!r}]"))), None)
    if isinstance(a, (list, tuple)) and type(a) is type(b):
        if len(a) != len(b):
            return f"{path}: length {len(a)} != {len(b)}"
        return next((d for i, (x, y) in enumerate(zip(a, b)) if (d := differs(x, y, f"{path}[{i}]"))), None)
    return None if type(a) is type(b) and a == b else f"{path}: {str(a)[:80]!r} != {str(b)[:80]!r}"


def main():
    spec = json.loads(sys.argv[1])
    root = os.path.abspath(spec["root"])
    sys.path[:0] = [os.path.join(root, os.path.dirname(spec["file"])), root]
    mod = importlib.import_module(os.path.splitext(os.path.basename(spec["file"]))[0])
    original = getattr(mod, spec["function"])
    args = eval(spec["setup"], vars(mod))  # the benchmark file is part of the project being run
    args = args if isinstance(args, tuple) else (args,)
    compiled = None
    if spec["variant"] != "original":
        sys.path.insert(0, spec["artifact"])
        compiled = getattr(importlib.import_module(spec["crate"]), spec["function"])
    if spec["variant"] == "verify":
        print(json.dumps({"difference": differs(original(*args), compiled(*args))}))
        return
    fn = compiled or original
    fn(*args)  # warm-up
    samples, start = [], time.perf_counter()
    while len(samples) < 3 or (time.perf_counter() - start < spec["budget"] and len(samples) < 60):
        t = time.perf_counter()
        fn(*args)
        samples.append((time.perf_counter() - t) * 1000)
    print(json.dumps({"samples": samples, "peakKb": peak_kb()}))


main()
