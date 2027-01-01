"""Runs every kernel in Python and through the compiled port, and reports any difference as JSON."""
import importlib
import json
import sys

import idioms
import kernels

INF, NAN = float("inf"), float("nan")
S = ["", "a", "the Cat sat", "  two  spaces ", "ÄöÜ ß é", "aaabbc", "123", "x=42 y", "😀 hi", "A-B-C", "tab\tnew\nline", "ABC", "don't"]
I = [[], [1], [3, -1, 2], [5, 5, 101, 7], [0, 9, 8, 4, 4, -3]]
CASES = {
    "levenshtein": [("kitten", "sitting"), ("", "abc"), ("é", "e"), ("😀a", "a")],
    "tokenize": [(s,) for s in S], "scan": [(s,) for s in S],
    "count": [(S,), ([],)], "top": [(S,), (S, 1), ([],)],
    "matmul": [([[1.0, 2.0], [3.0, 4.0]], [[0.5, 1.0], [2.0, -1.0]]), ([[1.0]], [[2.0, 3.0]]), ([[1.0, 2.0]], [[1.0]])],
    "sieve": [(1,), (2,), (50,), (0,)],
    "stats": [([1.0, 2.0, 4.5],), ([],), ([0.1] * 10,)],
    "group": [([("a", 1.0), ("b", 2.0), ("a", 3.5)],), ([],)],
    "fib": [(0,), (1,), (15,)], "parse": [("x=42 y",), ("nope",), ("",)],
    "label": [(3.0, 5), (3.14159, 1234567), (-0.005, -42)],
    "negative_index": [([1, 2, 3], -1), ([1, 2, 3], -3), ([1, 2, 3], 3), ([1, 2, 3], -4), ([], 0)],
    "slices": [([1, 2, 3, 4, 5], a, b) for a in (-9, -2, 0, 2, 9) for b in (-9, -1, 0, 3, 9)] + [([], 0, 1)],
    "str_slices": [(s, a, b) for s in ("", "héllo😀wörld") for a in (-20, -2, 0, 3, 20) for b in (-20, -1, 0, 4, 20)],
    "floor_ops": [(7, 2), (-7, 2), (7, -2), (-7, -2), (0, 5), (1, 0)],
    "float_ops": [(7.5, 2.0), (-7.5, 2.0), (7.5, -2.0), (-0.0, 3.0), (1.0, 0.0), (INF, 2.0), (1e300, 3.0)],
    "power": [(2,), (-3,), (3_000_000,)],
    "overflow": [(5,), (39,), (41,)], "bits": [(12, 10), (-12, 10), (-1, -7)],
    "rounding": [(x,) for x in (0.5, 1.5, 2.5, -0.5, -1.5, 2.675, 1.005, -2.345, 1e15, 0.0)],
    "fsum_like": [([0.1] * 10,), ([1e16, 1.0, -1e16],), ([],), ([INF, 1.0],)],
    "total": [(x,) for x in I], "words": [(s,) for s in S],
    "split_on": [(s, sep) for s in S for sep in (" ", "-", "a", "bb")] + [("a", "")],
    "strip_all": [(s,) for s in S], "cases": [(s,) for s in S],
    "find_all": [(s, t) for s in S for t in ("a", "é", "-", "sat", "")],
    "builder": [(s,) for s in S],
    "formatted": [(3.14159, 42, "ab"), (-2.5, -7, "it's"), (1e10, 255, "é"), (0.0, 0, ""), (1e-7, 1, 'q"'), (1e22, 10, "a\nb"), (123456789.125, 9, "x")],
    "dict_order": [(["b", "a", "b", "c"],), ([],)],
    "dict_delete": [(["b", "a", "cc", "d"], "a"), (["b"], "z")],
    "lookup": [({"a": 1}, "a"), ({"a": 1}, "b")],
    "nested": [([[1, 2, 3], [], [4, -1]],)],
    "common": [(["a", "b", "b", "c", "a", "d"],), ([],)],
    "uniq_sorted": [(x,) for x in I],
    "sort_stable": [([("a", 2), ("b", 1), ("c", 2), ("d", 1)],)],
    "sort_mixed": [([("b", 1.5), ("a", 1.5), ("z", 9.0), ("é", -1.0)],)],
    "zipped": [([1, 2, 3], [0.5, -1.0, 2.0]), ([1], [])],
    "any_all": [(x,) for x in I], "first_big": [(x, 3) for x in I],
    "parse_num": [("42",), (" -7 ",), ("x",), ("",), ("1_000",), ("3.5",), ("1__0",), ("+5",), ("inf",)],
    "collatz": [(27,), (1,)],
    "rotate": [([[1, 2], [3, 4]],), ([],)], "bubble": [(x,) for x in I], "stack": [(x,) for x in I],
    "compress": [(s,) for s in S], "vowels": [(s,) for s in S],
    "chained": [(x,) for x in (-1, 0, 1, 5, 10, 11, 100)],
    "defaults": [(3,), (3, 0.5), (3, 1.0, "é")], "raises": [(1,), (-1,)], "constants": [(1,), (5,)], "asserts": [(1,), (-1,), (7,)],
    "spans": [(s,) for s in S],
    "merge_pairs": [(["a", "b", "a", "b", "b"], "a", "b"), ([], "a", "b"), (["a"], "a", "b")],
    "trig": [(0.0,), (1.25,), (-3.0,)], "char_codes": [(s,) for s in S],
    "caesar": [("hello, World", 3), ("xyz", -30), ("", 1)],
    "late_change": [(x,) for x in I],
}


# Documented differences: integers are 64-bit, an empty float sum is 0.0, and `x ** 2` on floats overflows to infinity.
KNOWN = {
    "power(3000000,)": "OverflowError",
    "overflow(41,)": "OverflowError",
    "fsum_like([],)": "0.0",
    "float_ops(1e+300, 3.0)": "(3.3333333333333335e+299, 0.0, inf)",
}


def call(f, args):
    try:
        return repr(f(*args))
    except Exception as e:
        return type(e).__name__


port = importlib.import_module(sys.argv[1])
bad, n = [], 0
for mod, name, runs in [(m, k, v) for m, cases in ((kernels, CASES), (idioms, idioms.CASES)) for k, v in cases.items() if k not in idioms.REFUSED]:
    for args in runs:
        n += 1
        a = KNOWN.get(f"{name}{args!r}") or call(getattr(mod, name), args)
        try:
            b = call(getattr(port, name), args)
        except BaseException as e:
            b = type(e).__name__
        if a != b:
            bad.append(f"{name}{args!r}: Python {a} | Rust {b}")
missing = [k for m, cases in ((kernels, CASES), (idioms, idioms.CASES)) for k, v in vars(m).items() if getattr(v, "__module__", "") == m.__name__ and k not in cases]
print(json.dumps({"calls": n, "bad": bad, "missing": missing}))
