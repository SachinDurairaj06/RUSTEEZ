"""Web-server log analytics."""
import re
from collections import defaultdict

LINE_RE = re.compile(r'^(\S+) \[([^\]]+)\] "(\w+) ([^" ]+)" (\d{3}) (\d+) (\d+\.\d+)')


def parse_line(line: str) -> tuple[str, str, int, int, float] | None:
    m = LINE_RE.match(line)
    if not m:
        return None
    return m.group(1), m.group(4), int(m.group(5)), int(m.group(6)), float(m.group(7))


def percentile(sorted_values: list[float], q: float) -> float:
    if not sorted_values:
        return 0.0
    pos = (len(sorted_values) - 1) * q
    low = int(pos)
    high = min(low + 1, len(sorted_values) - 1)
    return sorted_values[low] + (sorted_values[high] - sorted_values[low]) * (pos - low)


def latency_by_path(lines: list[str]) -> dict[str, tuple[int, float, float]]:
    """Request count, median and p99 latency for every path."""
    groups = defaultdict(list)
    for line in lines:
        row = parse_line(line)
        if row is None:
            continue
        groups[row[1]].append(row[4])
    out = {}
    for path in sorted(groups):
        values = sorted(groups[path])
        out[path] = (len(values), percentile(values, 0.5), percentile(values, 0.99))
    return out


def top_talkers(lines: list[str], n: int) -> list[tuple[str, int]]:
    """Clients by transferred bytes."""
    totals = {}
    for line in lines:
        row = parse_line(line)
        if row is not None:
            totals[row[0]] = totals.get(row[0], 0) + row[3]
    return sorted(totals.items(), key=lambda kv: (-kv[1], kv[0]))[:n]


def make_lines(n: int) -> list[str]:
    paths = ["/", "/login", "/api/items", "/api/search", "/static/app.js", "/checkout"]
    lines = []
    for i in range(n):
        h = (i * 2654435761) % 4294967296
        lines.append(
            f'10.0.{h % 4}.{h % 251} [2026-01-{1 + i % 28:02d}T10:00:00Z] "GET {paths[h % len(paths)]}" '
            f"{500 if h % 53 == 0 else 200} {h % 50000} {(h % 9000) / 7000:.4f}"
        )
    return lines
