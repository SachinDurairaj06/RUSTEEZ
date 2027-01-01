"""Text cleaning: strips markup and normalises case, punctuation and whitespace, one character at a time."""


def clean_text(text: str) -> str:
    out = []
    in_tag = False
    last_space = True
    for ch in text:
        if ch == "<":
            in_tag = True
        elif ch == ">":
            in_tag = False
        elif not in_tag:
            if ch.isalnum() or ch == "'":
                out.append(ch.lower())
                last_space = False
            elif not last_space:
                out.append(" ")
                last_space = True
    return "".join(out).strip()


def preprocess_batch(docs: list[str]) -> list[str]:
    cleaned = []
    for doc in docs:
        cleaned.append(clean_text(doc))
    return cleaned
