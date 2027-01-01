import re
import math
from collections import Counter, defaultdict

WORD = re.compile(r"[a-z]+")
STOP = {"the", "a"}
LIMIT = 3
THIRD = 1 / 3
DOUBLE = LIMIT * 2
HELLO = "a" + "b"
TABLE = [1, 2, 3]


def constants(x: int) -> tuple[float, int, str, list[int], int]:
    return (x * THIRD, x + DOUBLE, HELLO, TABLE, TABLE[x % 3] + len(TABLE))

def levenshtein(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost))
        prev = cur
    return prev[-1]

def tokenize(text: str) -> list[str]:
    out = []
    for w in WORD.findall(text.lower()):
        if w not in STOP:
            out.append(w)
    return out

def count(docs: list[str]) -> dict[str, int]:
    c = {}
    for d in docs:
        for t in tokenize(d):
            c[t] = c.get(t, 0) + 1
    return c

def top(docs: list[str], n: int = 5):
    c = Counter()
    for d in docs:
        for t in tokenize(d):
            c[t] += 1
    return sorted(c.items(), key=lambda kv: (-kv[1], kv[0]))[:n]

def matmul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    n, m, p = len(a), len(b), len(b[0])
    out = [[0.0] * p for _ in range(n)]
    for i in range(n):
        for j in range(p):
            s = 0.0
            for k in range(m):
                s += a[i][k] * b[k][j]
            out[i][j] = s
    return out

def sieve(n: int) -> list[int]:
    flags = [True] * (n + 1)
    flags[0] = flags[1] = False
    i = 2
    while i * i <= n:
        if flags[i]:
            for j in range(i * i, n + 1, i):
                flags[j] = False
        i += 1
    return [i for i, f in enumerate(flags) if f]

def scan(s: str):
    words = []
    cur = ""
    i = 0
    while i < len(s):
        ch = s[i]
        if ch.isalpha():
            cur += ch
        elif cur:
            words.append(cur)
            cur = ""
        i += 1
    if cur:
        words.append(cur)
    return words

def stats(xs: list[float]) -> tuple[float, float]:
    if not xs:
        raise ValueError("empty input")
    mean = sum(xs) / len(xs)
    var = sum((x - mean) ** 2 for x in xs) / len(xs)
    return mean, math.sqrt(var)

def group(rows: list[tuple[str, float]]) -> dict[str, float]:
    g = defaultdict(list)
    for k, v in rows:
        g[k].append(v)
    return {k: max(v) for k, v in g.items()}

def fib(n: int) -> int:
    return n if n < 2 else fib(n - 1) + fib(n - 2)

def parse(line: str):
    m = re.match(r"(\w+)=(\d+)", line)
    if not m:
        return None
    return m.group(1), int(m.group(2))

def label(x: float, n: int) -> str:
    kind = "big" if x > LIMIT else "small"
    return f"{kind}:{x:.2f}|{n:>5}|{n:,}"


def negative_index(xs: list[int], i: int) -> int:
    return xs[i] + xs[-1]


def slices(xs: list[int], a: int, b: int) -> list[list[int]]:
    return [xs[a:b], xs[:a], xs[b:], xs[-2:], xs[::-1], xs[::2]]


def str_slices(s: str, a: int, b: int) -> list[str]:
    return [s[a:b], s[:a], s[b:], s[-3:], s[::-1]]


def floor_ops(a: int, b: int) -> tuple[int, int, float]:
    return a // b, a % b, a / b


def float_ops(a: float, b: float) -> tuple[float, float, float]:
    return a // b, a % b, a ** 2


def power(a: int) -> int:
    return a ** 3


def overflow(n: int) -> int:
    x = 1
    for _ in range(n):
        x *= 3
    return x


def bits(a: int, b: int) -> tuple[int, int, int, int, int]:
    return a & b, a | b, a ^ b, a << 3, a >> 2


def rounding(x: float) -> tuple[int, float, int, int]:
    return round(x), round(x, 2), int(x), math.floor(x)


def fsum_like(xs: list[float]) -> float:
    return sum(xs)


def total(xs: list[int]) -> int:
    t = 0
    for x in xs:
        if x < 0:
            continue
        if x > 100:
            break
        t += x
    return t


def words(s: str) -> list[str]:
    return s.split()


def split_on(s: str, sep: str) -> list[str]:
    return s.split(sep)


def strip_all(s: str) -> tuple[str, str, str]:
    return s.strip(), s.lstrip(), s.rstrip()


def cases(s: str) -> tuple[str, str, bool, bool, bool, bool]:
    return s.lower(), s.upper(), s.isdigit(), s.isalpha(), s.isupper(), s.isalnum()


def find_all(s: str, t: str) -> tuple[int, bool, bool, int, str]:
    return s.find(t), s.startswith(t), t in s, s.count(t), s.replace(t, "-")


def builder(s: str) -> str:
    out = []
    for ch in s:
        if ch.isalpha():
            out.append(ch.upper())
        elif ch == " ":
            out.append("_")
    return "<" + "".join(out) + ">"


def formatted(x: float, n: int, s: str) -> str:
    return f"{x:8.3f}|{x:.0f}|{n:04d}|{n:<6}|{n:>6}|{s:^9}|{s!r}|{x}|{x:.1%}"


def dict_order(xs: list[str]) -> list[tuple[str, int]]:
    d = {}
    for i, x in enumerate(xs):
        d[x] = i
    return list(d.items())


def dict_delete(xs: list[str], drop: str) -> dict[str, int]:
    d = {x: len(x) for x in xs}
    if drop in d:
        del d[drop]
    d[drop] = -1
    return d


def lookup(d: dict[str, int], k: str) -> int:
    return d[k]


def nested(rows: list[list[int]]) -> dict[int, list[int]]:
    out = {}
    for row in rows:
        for x in row:
            out.setdefault(x % 3, []).append(x)
    return out


def common(xs: list[str]) -> list[tuple[str, int]]:
    return Counter(xs).most_common(2)


def uniq_sorted(xs: list[int]) -> list[int]:
    return sorted(set(xs), reverse=True)


def sort_stable(rows: list[tuple[str, int]]) -> list[tuple[str, int]]:
    rows = sorted(rows, key=lambda r: r[1])
    return rows


def sort_mixed(rows: list[tuple[str, float]]) -> list[str]:
    return [n for n, _ in sorted(rows, key=lambda r: (-r[1], r[0]))]


def zipped(a: list[int], b: list[float]) -> list[float]:
    return [x * y for x, y in zip(a, b) if y > 0]


def any_all(xs: list[int]) -> tuple[bool, bool, int, int]:
    return any(x > 3 for x in xs), all(x > 0 for x in xs), max(xs), min(xs)


def first_big(xs: list[int], limit: int) -> int | None:
    for x in xs:
        if x > limit:
            return x
    return None


def parse_num(s: str) -> tuple[int, float]:
    return int(s), float(s)


def collatz(n: int) -> int:
    steps = 0
    while n != 1:
        n = n // 2 if n % 2 == 0 else 3 * n + 1
        steps += 1
    return steps


def rotate(grid: list[list[int]]) -> list[list[int]]:
    n = len(grid)
    out = [[0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            out[j][n - 1 - i] = grid[i][j]
    return out


def bubble(xs: list[int]) -> list[int]:
    a = list(xs)
    for i in range(len(a)):
        for j in range(0, len(a) - i - 1):
            if a[j] > a[j + 1]:
                a[j], a[j + 1] = a[j + 1], a[j]
    return a


def stack(xs: list[int]) -> tuple[list[int], int]:
    s = []
    popped = 0
    for x in xs:
        if x < 0 and s:
            popped += s.pop()
        else:
            s.append(x)
    return s, popped


def compress(s: str) -> str:
    out = ""
    i = 0
    while i < len(s):
        j = i
        while j < len(s) and s[j] == s[i]:
            j += 1
        out += s[i] + str(j - i)
        i = j
    return out


def vowels(s: str) -> dict[str, int]:
    c = {v: 0 for v in "aeiou"}
    for ch in s:
        if ch in c:
            c[ch] += 1
    return c


def chained(x: int) -> bool:
    return 0 < x <= 10 and not x == 5 or x == 100


def defaults(x: int, scale: float = 2.5, tag: str = "t") -> str:
    return tag + str(x * scale)


def asserts(x: int) -> int:
    assert x > 0, f"bad {x}"
    assert x != 7
    return x


def raises(x: int) -> int:
    if x < 0:
        raise ValueError(f"bad {x}")
    return x


def spans(s: str) -> list[str]:
    return re.sub(r"\s+", " ", s).split(" ")


def merge_pairs(tokens: list[str], a: str, b: str) -> list[str]:
    i = 0
    tokens = list(tokens)
    while i < len(tokens) - 1:
        if tokens[i] == a and tokens[i + 1] == b:
            tokens[i:i + 2] = [a + b]
        else:
            i += 1
    return tokens


def trig(x: float) -> tuple[float, float, float]:
    return math.sin(x), math.log(abs(x) + 1), math.exp(-x * x)


def char_codes(s: str) -> list[int]:
    return [ord(c) for c in s]


def caesar(s: str, k: int) -> str:
    return "".join(chr((ord(c) - 97 + k) % 26 + 97) if "a" <= c <= "z" else c for c in s)


def late_change(xs: list[int]) -> list[int]:
    i = 10
    for i in range(len(xs)):
        pass
    return [i, len(xs)]
