"""Feature engineering: TF-IDF vectors and pairwise cosine similarity in plain Python."""
import math


def tfidf(docs: list[str]) -> list[dict[str, float]]:
    df = {}
    tfs = []
    for doc in docs:
        tf = {}
        for word in doc.split():
            tf[word] = tf.get(word, 0) + 1
        for word in tf:
            df[word] = df.get(word, 0) + 1
        tfs.append(tf)
    n = len(docs)
    vectors = []
    for tf in tfs:
        total = sum(tf.values())
        vectors.append({w: (c / total) * math.log((1 + n) / (1 + df[w])) for w, c in tf.items()})
    return vectors


def cosine_matrix(rows: list[list[float]]) -> list[list[float]]:
    norms = [math.sqrt(sum(x * x for x in row)) for row in rows]
    out = []
    for i in range(len(rows)):
        line = []
        for j in range(len(rows)):
            dot = 0.0
            for k in range(len(rows[i])):
                dot += rows[i][k] * rows[j][k]
            denom = norms[i] * norms[j]
            line.append(dot / denom if denom > 0 else 0.0)
        out.append(line)
    return out


def make_rows(n: int, dim: int) -> list[list[float]]:
    return [[((i * 31 + j * 17) % 101) / 101.0 - 0.5 for j in range(dim)] for i in range(n)]
