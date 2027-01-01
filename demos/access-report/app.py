"""Service report: `python app.py [lines]` prints latency, errors and top error patterns.

Plain standard-library Python. RUSTEEZ promotes the whole program to a standalone Rust binary.
"""
import sys

from stats import aggregate, histogram, percentile

SERVICES = ["auth", "billing", "catalog", "search", "gateway"]
BARS = " .:-=+*#"


def generate(n: int) -> list[str]:
    """Synthetic traffic, so that the demo runs without input files."""
    lines = []
    state = 7
    for i in range(n):
        state = (state * 1664525 + 1013904223) % 4294967296
        service = SERVICES[(state >> 8) % len(SERVICES)]
        level = "ERROR" if state % 19 == 0 else "INFO"
        duration = (state % 100000) / 250.0
        lines.append(f"2026-01-01T00:00:{i % 60:02d}Z {level} {service} {duration:.3f} request {state % 5000} to shard {state % 7} done")
    return lines


def read_lines(path: str) -> list[str]:
    lines = []
    with open(path) as f:
        for line in f:
            lines.append(line)
    return lines


def spark(counts: list[int]) -> str:
    top = max(counts)
    return "".join([BARS[min(len(BARS) - 1, c * len(BARS) // (top + 1))] for c in counts])


def main():
    arg = sys.argv[1] if len(sys.argv) > 1 else "20000"
    lines = generate(int(arg)) if arg.isdigit() else read_lines(arg)
    durations, errors, patterns, skipped = aggregate(lines)
    print(f"{len(lines):,} lines, {skipped} skipped")
    print(f"{'service':<10}{'count':>9}{'p50 ms':>10}{'p99 ms':>10}{'errors':>8}  distribution")
    for service in sorted(durations):
        values = durations[service]
        print(f"{service:<10}{len(values):>9,}{percentile(values, 0.5):>10.2f}{percentile(values, 0.99):>10.2f}{errors.get(service, 0):>8}  {spark(histogram(values, 24))}")
    print("top error patterns:")
    for pattern, count in patterns:
        print(f"  {count:>6}  {pattern}")


if __name__ == "__main__":
    main()
