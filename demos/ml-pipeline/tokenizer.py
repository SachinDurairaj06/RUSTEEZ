"""Byte-pair-encoding tokenizer: vocabulary counting, merge training and greedy encoding."""
import re

from preprocess import clean_text

WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")


def word_counts(docs: list[str]) -> dict[str, int]:
    counts = {}
    for doc in docs:
        for word in WORD_RE.findall(doc.lower()):
            counts[word] = counts.get(word, 0) + 1
    return counts


def count_pairs(words: list[list[str]], freqs: list[int]) -> dict[tuple[str, str], int]:
    pairs = {}
    for symbols, freq in zip(words, freqs):
        for i in range(len(symbols) - 1):
            pair = (symbols[i], symbols[i + 1])
            pairs[pair] = pairs.get(pair, 0) + freq
    return pairs


def merge_word(symbols: list[str], left: str, right: str) -> list[str]:
    merged = []
    i = 0
    while i < len(symbols):
        if i + 1 < len(symbols) and symbols[i] == left and symbols[i + 1] == right:
            merged.append(left + right)
            i += 2
        else:
            merged.append(symbols[i])
            i += 1
    return merged


def train_bpe(docs: list[str], num_merges: int) -> list[tuple[str, str]]:
    counts = word_counts(docs)
    words = [list(w) for w in counts]
    freqs = list(counts.values())
    merges = []
    for _ in range(num_merges):
        pairs = count_pairs(words, freqs)
        if not pairs:
            break
        best = max(pairs.items(), key=lambda kv: (kv[1], kv[0]))
        left, right = best[0]
        merges.append((left, right))
        words = [merge_word(w, left, right) for w in words]
    return merges


def encode(text: str, merges: list[tuple[str, str]]) -> list[str]:
    ranks = {pair: i for i, pair in enumerate(merges)}
    tokens = []
    for word in clean_text(text).split():
        symbols = list(word)
        while len(symbols) > 1:
            best_rank = len(merges)
            best_at = -1
            for i in range(len(symbols) - 1):
                rank = ranks.get((symbols[i], symbols[i + 1]), best_rank)
                if rank < best_rank:
                    best_rank = rank
                    best_at = i
            if best_at < 0:
                break
            symbols[best_at:best_at + 2] = [symbols[best_at] + symbols[best_at + 1]]
        tokens.extend(symbols)
    return tokens


def encode_batch(docs: list[str], merges: list[tuple[str, str]], max_len: int) -> list[list[int]]:
    """Map every document to padded token ids."""
    vocab = {"<pad>": 0, "<unk>": 1}
    for left, right in merges:
        vocab[left + right] = len(vocab)
    batch = []
    for doc in docs:
        ids = []
        for token in WORD_RE.findall(doc.lower()):
            ids.append(vocab.get(token, 1))
        ids = ids[:max_len]
        while len(ids) < max_len:
            ids.append(0)
        batch.append(ids)
    return batch
