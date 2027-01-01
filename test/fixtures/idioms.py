"""Everyday Python, written the way people write it. Each function runs in Python and in Rust on the same input."""
import math
import re
from collections import Counter, defaultdict, deque


def count_words(text: str) -> dict[str, int]:
    counts = {}
    for word in text.split():
        word = word.strip(".,!?").lower()
        counts[word] = counts.get(word, 0) + 1
    return counts


def clean_lines(lines: list[str]) -> list[str]:
    out = []
    for i, line in enumerate(lines):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        out.append(f"{i}: {line}")
    return out


def two_sum(nums: list[int], target: int) -> tuple[int, int] | None:
    seen = {}
    for i, x in enumerate(nums):
        if target - x in seen:
            return seen[target - x], i
        seen[x] = i
    return None


def is_palindrome(s: str) -> bool:
    s = re.sub(r"[^a-z0-9]", "", s.lower())
    return s == s[::-1]


def moving_average(xs: list[float], k: int) -> list[float]:
    window = deque()
    total = 0.0
    out = []
    for x in xs:
        window.append(x)
        total += x
        if len(window) > k:
            total -= window.popleft()
        out.append(total / len(window))
    return out


def invert(index: dict[str, list[str]]) -> dict[str, list[str]]:
    out = defaultdict(list)
    for key, values in index.items():
        for v in values:
            out[v].append(key)
    return dict(out)


def softmax(xs: list[float]) -> list[float]:
    m = max(xs)
    exps = [math.exp(x - m) for x in xs]
    s = sum(exps)
    return [e / s for e in exps]


def normalize(rows: list[list[float]]) -> list[list[float]]:
    result = []
    for row in rows:
        mean = sum(row) / len(row)
        std = math.sqrt(sum((x - mean) ** 2 for x in row) / len(row))
        result.append([(x - mean) / std if std else 0.0 for x in row])
    return result


def bfs(graph: dict[int, list[int]], start: int) -> list[int]:
    seen = {start}
    queue = deque([start])
    order = []
    while queue:
        node = queue.popleft()
        order.append(node)
        for nxt in graph.get(node, []):
            if nxt not in seen:
                seen.add(nxt)
                queue.append(nxt)
    return order


def lcs(a: str, b: str) -> str:
    dp = [[0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(len(a)):
        for j in range(len(b)):
            if a[i] == b[j]:
                dp[i + 1][j + 1] = dp[i][j] + 1
            else:
                dp[i + 1][j + 1] = max(dp[i][j + 1], dp[i + 1][j])
    i, j = len(a), len(b)
    out = []
    while i > 0 and j > 0:
        if a[i - 1] == b[j - 1]:
            out.append(a[i - 1])
            i -= 1
            j -= 1
        elif dp[i - 1][j] >= dp[i][j - 1]:
            i -= 1
        else:
            j -= 1
    return "".join(reversed(out))


def binary_search(xs: list[int], x: int) -> int:
    lo, hi = 0, len(xs) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        if xs[mid] == x:
            return mid
        if xs[mid] < x:
            lo = mid + 1
        else:
            hi = mid - 1
    return -1


def quicksort(xs: list[int]) -> list[int]:
    if len(xs) <= 1:
        return xs
    pivot = xs[len(xs) // 2]
    left = [x for x in xs if x < pivot]
    middle = [x for x in xs if x == pivot]
    right = [x for x in xs if x > pivot]
    return quicksort(left) + middle + quicksort(right)


def parse_query(query: str) -> dict[str, str]:
    params = {}
    for part in query.split("&"):
        if "=" in part:
            key, value = part.split("=", 1)
            params[key] = value.replace("+", " ")
    return params


def parse_csv(text: str) -> list[dict[str, str]]:
    lines = text.split("\n")
    header = lines[0].split(",")
    rows = []
    for line in lines[1:]:
        cells = line.split(",")
        if len(cells) == len(header):
            rows.append(dict(zip(header, cells)))
    return rows


def confusion(y_true: list[int], y_pred: list[int], n: int) -> list[list[int]]:
    m = [[0 for _ in range(n)] for _ in range(n)]
    for t, p in zip(y_true, y_pred):
        m[t][p] += 1
    return m


def f1(y_true: list[int], y_pred: list[int]) -> float:
    tp = sum(1 for t, p in zip(y_true, y_pred) if t == 1 and p == 1)
    fp = sum(1 for t, p in zip(y_true, y_pred) if t == 0 and p == 1)
    fn = sum(1 for t, p in zip(y_true, y_pred) if t == 1 and p == 0)
    if tp == 0:
        return 0.0
    precision, recall = tp / (tp + fp), tp / (tp + fn)
    return 2 * precision * recall / (precision + recall)


def most_common(words: list[str], n: int) -> list[tuple[str, int]]:
    return Counter(words).most_common(n)


def rank(scores: dict[str, float]) -> list[str]:
    return [k for k, _ in sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))]


def chunks(xs: list[int], size: int) -> list[list[int]]:
    return [xs[i:i + size] for i in range(0, len(xs), size)]


def flatten(rows: list[list[int]]) -> list[int]:
    return [x for row in rows for x in row]


def transpose(m: list[list[int]]) -> list[list[int]]:
    return [[row[i] for row in m] for i in range(len(m[0]))]


def title_case(s: str) -> str:
    return " ".join(w[0].upper() + w[1:].lower() if w else w for w in s.split(" "))


def run_length(s: str) -> str:
    if not s:
        return ""
    out = ""
    prev, n = s[0], 1
    for c in s[1:]:
        if c == prev:
            n += 1
        else:
            out += f"{prev}{n}"
            prev, n = c, 1
    return out + f"{prev}{n}"


def ngrams(tokens: list[str], n: int) -> dict[str, int]:
    counts = {}
    for i in range(len(tokens) - n + 1):
        gram = " ".join(tokens[i:i + n])
        if gram not in counts:
            counts[gram] = 0
        counts[gram] += 1
    return counts


def gcd(a: int, b: int) -> int:
    while b:
        a, b = b, a % b
    return a


def primes(limit: int) -> list[int]:
    found = []
    n = 2
    while n < limit:
        for p in found:
            if p * p > n:
                found.append(n)
                break
            if n % p == 0:
                break
        else:
            found.append(n)
        n += 1
    return found


def sieve_primes(limit: int) -> list[int]:
    is_prime = [True] * (limit + 1)
    for p in range(2, int(limit ** 0.5) + 1):
        if is_prime[p]:
            for k in range(p * p, limit + 1, p):
                is_prime[k] = False
    return [i for i in range(2, limit + 1) if is_prime[i]]


def mandelbrot(w: int, h: int, limit: int) -> list[int]:
    out = []
    for y in range(h):
        for x in range(w):
            cr, ci = 3.0 * x / w - 2.0, 2.0 * y / h - 1.0
            zr = zi = 0.0
            n = 0
            while n < limit and zr * zr + zi * zi <= 4.0:
                zr, zi = zr * zr - zi * zi + cr, 2.0 * zr * zi + ci
                n += 1
            out.append(n)
    return out


def knapsack(weights: list[int], values: list[int], cap: int) -> int:
    best = [0] * (cap + 1)
    for w, v in zip(weights, values):
        for c in range(cap, w - 1, -1):
            best[c] = max(best[c], best[c - w] + v)
    return best[-1]


def distances(points: list[tuple[float, float]]) -> list[float]:
    out = []
    for i, (x1, y1) in enumerate(points):
        for x2, y2 in points[i + 1:]:
            out.append(((x1 - x2) ** 2 + (y1 - y2) ** 2) ** 0.5)
    return out


def valid_brackets(s: str) -> bool:
    pairs = {")": "(", "]": "[", "}": "{"}
    stack = []
    for c in s:
        if c in "([{":
            stack.append(c)
        elif c in pairs:
            if not stack or stack.pop() != pairs[c]:
                return False
    return not stack


def group_anagrams(words: list[str]) -> list[list[str]]:
    groups = {}
    for w in words:
        key = "".join(sorted(w))
        groups.setdefault(key, []).append(w)
    return list(groups.values())


def update_all(d: dict[str, int], more: dict[str, int]) -> dict[str, int]:
    out = dict(d)
    out.update(more)
    for k in list(out.keys()):
        if out[k] < 0:
            del out[k]
    return out


def first_match(lines: list[str], pattern_word: str) -> str:
    for line in lines:
        if pattern_word in line:
            found = line
            break
    else:
        found = "none"
    return found


def emails(text: str) -> list[str]:
    return sorted(set(re.findall(r"[\w.]+@[\w.]+", text)))


def percent(part: int, whole: int) -> str:
    if whole == 0:
        return "n/a"
    return f"{part / whole:.1%} of {whole:,}"


def table(rows: list[tuple[str, int]]) -> str:
    width = max(len(name) for name, _ in rows)
    return "\n".join(f"{name:<{width}} {n:>5}" for name, n in rows)


def accumulate(xs: list[int]) -> list[int]:
    out = [0] * len(xs)
    run = 0
    for i in range(len(xs) - 1, -1, -1):
        run += xs[i]
        out[i] = run
    return out


def swap_case(s: str) -> str:
    out = ""
    for c in s:
        out += c.lower() if c.isupper() else c.upper()
    return out


def digits(n: int) -> list[int]:
    return [int(c) for c in str(abs(n))]


def reverse_words(s: str) -> str:
    return " ".join(s.split()[::-1])


def argmax(xs: list[float]) -> int:
    best = 0
    for i in range(1, len(xs)):
        if xs[i] > xs[best]:
            best = i
    return best


def argmax_key(xs: list[float]) -> int:
    return max(range(len(xs)), key=lambda i: xs[i])


def set_ops(a: list[int], b: list[int]) -> tuple[list[int], list[int], list[int]]:
    x, y = set(a), set(b)
    return sorted(x & y), sorted(x | y), sorted(x - y)


def jaccard(a: str, b: str) -> float:
    x, y = set(a.split()), set(b.split())
    return len(x & y) / len(x | y) if x or y else 0.0


def negative_rows(rows: list[list[int]]) -> list[int]:
    out = []
    for i, r in enumerate(rows):
        if not r:
            out.append(-1)
        else:
            for x in r:
                if x < 0:
                    break
            else:
                continue
            out.append(i)
    return out


def same_kind(a: dict[str, str], b: dict[str, str], k: str) -> list[bool]:
    return [a.get(k) == b.get(k), a.get(k) == "x", "x" != b.get(k)]


# The engine says no to these: a list that grows while it is iterated, and a width computed at run time.
REFUSED = ["primes", "table"]

CASES = {
    "negative_rows": [([[1], [], [2, -1], [-3]],), ([],)],
    "same_kind": [({"k": "x"}, {"k": "x"}, "k"), ({"k": "x"}, {}, "k"), ({}, {}, "q")],
    "count_words": [("The quick, the slow! THE end.",), ("",)],
    "clean_lines": [([" a ", "", "# x", "b"],)],
    "two_sum": [([2, 7, 11, 15], 9), ([1, 2], 9)],
    "is_palindrome": [("A man, a plan, a canal: Panama",), ("no",)],
    "moving_average": [([1.0, 2.0, 3.0, 4.0], 2), ([], 3)],
    "invert": [({"a": ["x", "y"], "b": ["x"]},), ({},)],
    "softmax": [([1.0, 2.0, 3.0],), ([1000.0, 0.0],)],
    "normalize": [([[1.0, 2.0, 3.0], [5.0, 5.0]],)],
    "bfs": [({1: [2, 3], 2: [4], 3: [4], 4: []}, 1), ({}, 7)],
    "lcs": [("AGGTAB", "GXTXAYB"), ("", "a"), ("ünï", "nïx")],
    "binary_search": [([1, 3, 5, 7], 5), ([1, 3], 4), ([], 1)],
    "quicksort": [([3, 1, 2, 3, -1],), ([],)],
    "parse_query": [("a=1&b=x+y&c",), ("",), ("a=b=c",)],
    "parse_csv": [("a,b\n1,2\n3\n4,5",), ("a",)],
    "confusion": [([0, 1, 1], [0, 1, 0], 2)],
    "f1": [([1, 0, 1, 1], [1, 1, 0, 1]), ([0], [0])],
    "most_common": [(["a", "b", "a", "c", "b", "a"], 2)],
    "rank": [({"b": 1.0, "a": 1.0, "c": 3.0},)],
    "chunks": [([1, 2, 3, 4, 5], 2), ([], 2), ([1], 0)],
    "flatten": [([[1, 2], [], [3]],)], "transpose": [([[1, 2, 3], [4, 5, 6]],), ([],)],
    "title_case": [("hello wORLD  x",), ("éa",)], "run_length": [("aaabbc",), ("",), ("é",)],
    "ngrams": [(["a", "b", "a", "b"], 2), (["a"], 3)],
    "gcd": [(48, 36), (-48, 36), (0, 0)], "primes": [(30,)], "sieve_primes": [(50,), (1,)],
    "mandelbrot": [(8, 6, 50)], "knapsack": [([1, 3, 4], [15, 20, 30], 4)],
    "distances": [([(0.0, 0.0), (3.0, 4.0), (1.0, 1.0)],)],
    "valid_brackets": [("([]{})",), ("(]",), ("((",), ("",)],
    "group_anagrams": [(["eat", "tea", "tan", "ate", "nat", "bat"],)],
    "update_all": [({"a": 1, "b": 2}, {"b": -1, "c": 3})],
    "first_match": [(["abc", "xbz"], "b"), (["abc"], "q")],
    "emails": [("b@x.org, a.b@y.com b@x.org",)],
    "percent": [(1, 3), (5, 0), (123456, 1234567)], "table": [([("ab", 3), ("abcd", 12345)],)],
    "accumulate": [([1, 2, 3],), ([],)], "swap_case": [("aBc É1",)], "digits": [(-120,), (0,)],
    "reverse_words": [("  a b  c ",)], "argmax": [([1.0, 5.0, 5.0, 2.0],)], "argmax_key": [([1.0, 5.0, 5.0, 2.0],), ([],)],
    "set_ops": [([1, 2, 3], [2, 3, 4])], "jaccard": [("a b c", "b c d"), ("", "")],
}
