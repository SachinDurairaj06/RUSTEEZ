"""Numerical kernels written the way they often start out: nested lists and loops."""
import math


def matmul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    n, m, p = len(a), len(b), len(b[0])
    out = [[0.0] * p for _ in range(n)]
    for i in range(n):
        for j in range(p):
            acc = 0.0
            for k in range(m):
                acc += a[i][k] * b[k][j]
            out[i][j] = acc
    return out


def make_matrix(n: int, seed: int) -> list[list[float]]:
    return [[((i * 37 + j * 91 + seed) % 199) / 199.0 for j in range(n)] for i in range(n)]


def kmeans(points: list[tuple[float, float]], k: int, rounds: int) -> list[tuple[float, float]]:
    centers = points[:k]
    for _ in range(rounds):
        sums = [(0.0, 0.0, 0) for _ in range(k)]
        for x, y in points:
            best = 0
            best_dist = float("inf")
            for c in range(k):
                cx, cy = centers[c]
                dist = (x - cx) ** 2 + (y - cy) ** 2
                if dist < best_dist:
                    best_dist = dist
                    best = c
            sx, sy, n = sums[best]
            sums[best] = (sx + x, sy + y, n + 1)
        centers = [(sx / n, sy / n) if n > 0 else centers[i] for i, (sx, sy, n) in enumerate(sums)]
    return centers


def make_points(n: int) -> list[tuple[float, float]]:
    return [(math.sin(i * 0.37) * (i % 13), math.cos(i * 0.91) * (i % 7)) for i in range(n)]


def rolling_zscore(values: list[float], window: int) -> list[float]:
    """Anomaly score of each value against the window before it."""
    out = []
    for i in range(len(values)):
        if i < window:
            out.append(0.0)
            continue
        mean = 0.0
        for j in range(i - window, i):
            mean += values[j]
        mean /= window
        var = 0.0
        for j in range(i - window, i):
            var += (values[j] - mean) ** 2
        std = math.sqrt(var / window)
        out.append((values[i] - mean) / std if std > 1e-12 else 0.0)
    return out


def make_series(n: int) -> list[float]:
    return [math.sin(i / 25.0) * 10 + (50.0 if i % 997 == 0 else 0.0) for i in range(n)]
