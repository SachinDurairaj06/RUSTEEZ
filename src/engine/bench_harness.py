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


WORDS = ["the", "Rust", "a1", "GET /api 200", "x=y&z", "naïve", "日本", "🦀", "--", "don't", "3.14", "-7", " ", "\t", "\n", ",", "<b>", "{}"]


def make(t, r, size, mod, recs):
    """A random value of an inferred type."""
    k = t["t"]
    if k == "int":
        return r.choice([0, 1, 2, -1, r.randint(0, size), r.randint(-size, 2 * size)])
    if k == "float":
        return r.choice([0.0, 1.0, -1.5, float(r.randint(-size, size)), r.uniform(-size, size), r.random()])
    if k == "bool":
        return r.random() < 0.5
    if k == "char":
        return r.choice("abcXYZ019 .,-_ñ")
    if k == "str":
        return r.choice(["", " "]).join(r.choice([r.choice(WORDS), r.choice("abcdefgh"), str(r.randint(0, 99))]) for _ in range(r.randint(0, size)))
    if k == "none":
        return None
    if k == "opt":
        return None if r.random() < 0.3 else make(t["e"], r, size, mod, recs)
    if k == "list":
        n = r.randint(0, size)
        if t["e"]["t"] == "list" and r.random() < 0.7:  # a matrix: rows of one length
            m = r.randint(1, size)
            return [[make(t["e"]["e"], r, size // 2 + 1, mod, recs) for _ in range(m)] for _ in range(n)]
        return [make(t["e"], r, size if t["e"]["t"] in ("int", "float") else size // 2 + 1, mod, recs) for _ in range(n)]
    if k == "set":
        return {make(t["e"], r, size, mod, recs) for _ in range(r.randint(0, size))}
    if k == "tuple":
        return tuple(make(x, r, size, mod, recs) for x in t["es"])
    if k == "dict":
        return {make(t["k"], r, size // 2 + 1, mod, recs): make(t["v"], r, size // 2 + 1, mod, recs) for _ in range(r.randint(0, size))}
    return getattr(mod, t["name"])(**{f["name"]: make(f["ann"], r, size // 2 + 1, mod, recs) for f in recs[t["name"]]})


def vary(v, r, size):
    """A smaller, changed copy of a realistic argument."""
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, int):
        return r.randint(min(0, v), max(0, v)) if abs(v) < 10_000 else v
    if isinstance(v, float):
        return v * r.choice([1.0, -1.0, 0.0, r.random()])
    if isinstance(v, str):
        i = r.randint(0, len(v))
        return v[i:i + 8 * size] + r.choice(["", r.choice(WORDS)])
    if isinstance(v, (list, tuple)):
        if isinstance(v, tuple):
            return tuple(vary(x, r, size) for x in v)
        i = r.randint(0, len(v))
        return [vary(x, r, size) if r.random() < 0.3 else x for x in v[i:i + 2 * size]]
    if isinstance(v, dict):
        return {k: vary(v[k], r, size) for k in r.sample(list(v), min(len(v), r.randint(0, 2 * size)))}
    return v


def fuzz(spec, mod, original, compiled, args):
    """Calls both versions with the same generated inputs. One JSON line per call, so a hang loses only that call."""
    import copy
    import random
    import threading
    beat = [time.monotonic()]

    def watchdog():
        while time.monotonic() - beat[0] < 2:
            time.sleep(0.1)
        os._exit(75)

    def call(fn, a):
        try:
            return "value", fn(*copy.deepcopy(a))
        except Exception as e:
            return type(e).__name__, str(e)[:120]

    threading.Thread(target=watchdog, daemon=True).start()
    recs = {x["name"]: x["fields"] for x in spec["records"]}
    start, cap = time.monotonic(), 24
    for i in range(spec["from"], spec["runs"]):
        if time.monotonic() - start > spec["budget"]:
            break
        r, size = random.Random(spec["seed"] + i), min(cap, 2 + i // 10)
        a = tuple(vary(x, r, size) for x in args) if args and r.random() < 0.6 else tuple(make(t, r, size, mod, recs) for t in spec["types"])
        print(json.dumps({"i": i, "start": True}), flush=True)
        beat[0] = t = time.monotonic()
        (ka, va), (kb, vb) = call(original, a), call(compiled, a)
        if time.monotonic() - t > 0.05:
            cap = max(3, size // 2)
        beat[0] = time.monotonic()
        if ka == kb == "value":
            d = differs(va, vb)
            out, why = ("differs", d) if d else ("same", None)
        elif ka != "value" and kb != "value":
            out, why = "error", None if ka == kb else f"{ka} became {kb}"
        elif ka == "value":
            out, why = "stopped", f"{kb}: {vb}"
        else:
            out, why = "differs", f"the original raised {ka}: {va}, the port returned {str(vb)[:80]!r}"
        print(json.dumps({"i": i, "out": out, "why": why, **({"args": repr(a)[:300]} if out in ("differs", "stopped") else {})}), flush=True)


def main():
    spec = json.loads(sys.argv[1])
    root = os.path.abspath(spec["root"])
    sys.path[:0] = [os.path.join(root, os.path.dirname(spec["file"])), root]
    mod = importlib.import_module(os.path.splitext(os.path.basename(spec["file"]))[0])
    original = getattr(mod, spec["function"])
    args = eval(spec["setup"], vars(mod)) if spec.get("setup") else ()  # the benchmark file is part of the project being run
    args = args if isinstance(args, tuple) else (args,)
    compiled = None
    if spec["variant"] != "original":
        sys.path.insert(0, spec["artifact"])
        compiled = getattr(importlib.import_module(spec["crate"]), spec["function"])
    if spec["variant"] == "verify":
        print(json.dumps({"difference": differs(original(*args), compiled(*args))}))
        return
    if spec["variant"] == "fuzz":
        return fuzz(spec, mod, original, compiled, args)
    fn = compiled or original
    fn(*args)  # warm-up
    samples, start = [], time.perf_counter()
    while len(samples) < 3 or (time.perf_counter() - start < spec["budget"] and len(samples) < 60):
        t = time.perf_counter()
        fn(*args)
        samples.append((time.perf_counter() - t) * 1000)
    print(json.dumps({"samples": samples, "peakKb": peak_kb()}))


main()
