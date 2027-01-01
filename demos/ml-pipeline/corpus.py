"""Data loading: a deterministic synthetic corpus, so the demo needs no downloads."""

WORDS = (
    "neural network gradient tokenizer attention transformer embedding batch learning rate loss "
    "the a of and to in for with on model data training inference vector matrix layer running "
    "optimizer schedule warmup checkpoint decoder encoder sequence padding mask quantized don't it's"
).split()


def make_corpus(n: int, words_per_doc: int = 120) -> list[str]:
    docs = []
    state = 42
    for i in range(n):
        parts = []
        for j in range(words_per_doc):
            state = (state * 1103515245 + 12345) % 2147483648
            word = WORDS[(state >> 16) % len(WORDS)]
            if state % 11 == 0:
                word = word.upper() + "!"
            if state % 17 == 0:
                word = "<b>" + word + "</b>"
            parts.append(word)
        docs.append(" ".join(parts))
    return docs


def load_documents(path: str) -> list[str]:
    with open(path, encoding="utf-8") as f:
        return [line.strip() for line in f if line.strip()]
