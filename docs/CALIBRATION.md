# Calibration

The Inspector's expected speedup is a range from the table in `src/engine/inspect.ts`. The ranges were set from these measurements, and they are deliberately wide: they describe a kind of code, not your function. Use the Benchmark Arena for a real number.

Measured on 2027-01-01 with `rusteez bench`, on Windows 11 with 12 threads, Python 3.12.10, Node 24.19.0 and rustc 1.100.1 (`windows-gnu`). Times are medians per call and include copying arguments and results. The two versions run in separate processes, after their results are compared.

| Case | Kind | Original | Rust | Speedup |
|---|---|--:|--:|--:|
| K-means, 20,000 points | Python, numeric, nested | 181 ms | 850 µs | 213.0× |
| Rolling z-score, 20,000 values | Python, numeric, nested | 141 ms | 2.2 ms | 64.9× |
| Cosine similarity, 180 × 180 | Python, numeric, nested | 142 ms | 2.2 ms | 65.6× |
| Matrix multiply, 140 × 140 | Python, numeric, nested | 161 ms | 3.5 ms | 46.3× |
| Clean 1,500 documents | Python, text, nested | 147 ms | 8.4 ms | 17.5× |
| BPE encode, 48,000 words | Python, collections, nested | 203 ms | 39.2 ms | 5.2× |
| Whole program, 150,000 lines | Python, standalone binary | 437 ms | 113 ms | 3.9× |
| Parse 60,000 log lines | Python, regex | 81.8 ms | 24.8 ms | 3.3× |
| Train BPE, 60 merges | Python, collections, nested | 24.8 ms | 8.4 ms | 2.9× |
| Encode 1,500 documents | Python, collections, nested | 52.3 ms | 21.1 ms | 2.5× |
| Aggregate 40,000 lines | Python, collections | 29.9 ms | 12.9 ms | 2.3× |
| TF-IDF, 800 documents | Python, collections, nested | 33.4 ms | 20.1 ms | 1.7× |
| Edit distance, 2,000 characters | TypeScript, numeric, nested | 35.7 ms | 12.2 ms | 2.9× |
| Nearest neighbours, 50,000 × 32 | TypeScript, numeric, `Float64Array` | 12.7 ms | 5.6 ms | 2.3× |
| Fuzzy search, 20,000 words | TypeScript, text | 13.9 ms | 7.5 ms | 1.9× |
| Term frequencies, 2,000 documents | TypeScript, collections | 30.2 ms | 16.3 ms | 1.8× |
| Summarize 30,000 orders | TypeScript, array of objects | 1.3 ms | 21.8 ms | 0.1× |

## What we learned

- Python number loops gain the most, because every intermediate number is an object.
- V8 already compiles hot loops, so JavaScript gains 2–3× at best here.
- Dictionaries and strings have to be copied across the boundary. That caps the gain.
- An array of JavaScript objects costs more to copy than a single pass over it saves. The Inspector marks such functions `KEEP IN ORIGINAL`.
