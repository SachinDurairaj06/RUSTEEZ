"""Parses `timestamp level service duration_ms message` lines."""


def parse_record(line: str) -> tuple[str, str, float, str] | None:
    parts = line.strip().split(" ", 4)
    if len(parts) < 5:
        return None
    return parts[1], parts[2], float(parts[3]), parts[4]


def fingerprint(message: str) -> str:
    """Collapse numbers so that similar messages group together."""
    out = ""
    in_number = False
    for ch in message:
        if ch.isdigit():
            if not in_number:
                out += "#"
            in_number = True
        else:
            out += ch
            in_number = False
    return out
