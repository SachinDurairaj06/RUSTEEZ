"""Aggregation."""
from collections import Counter

from parser import fingerprint, parse_record


def percentile(values: list[float], q: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * q))]


def aggregate(lines: list[str]) -> tuple[dict[str, list[float]], dict[str, int], list[tuple[str, int]], int]:
    durations = {}
    errors = {}
    patterns = Counter()
    skipped = 0
    for line in lines:
        record = parse_record(line)
        if record is None:
            skipped += 1
            continue
        level, service, duration, message = record
        if service not in durations:
            durations[service] = []
        durations[service].append(duration)
        if level == "ERROR":
            errors[service] = errors.get(service, 0) + 1
            patterns[fingerprint(message)] += 1
    return durations, errors, patterns.most_common(5), skipped


def histogram(values: list[float], buckets: int) -> list[int]:
    top = max(values)
    counts = [0] * buckets
    for v in values:
        counts[min(buckets - 1, int(v / top * buckets))] += 1
    return counts
