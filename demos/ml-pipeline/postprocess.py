"""Post-processing: turn class probabilities into ranked labels."""


def rank_labels(probs: list[list[float]], labels: list[str], k: int) -> list[list[tuple[str, float]]]:
    ranked = []
    for row in probs:
        scored = [(labels[i], p) for i, p in enumerate(row)]
        scored.sort(key=lambda lp: -lp[1])
        ranked.append(scored[:k])
    return ranked
