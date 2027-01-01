# Calibration

The Inspector's expected speedup is a range from the table in `src/engine/inspect.ts`. The ranges were set from these measurements, and they are deliberately wide: they describe a kind of code, not your function. Use the Benchmark Arena for a real number.

Measured on 2027-01-01 with `rustez bench`, on Windows 11 with 12 threads, Python 3.12.10, Node 24.19.0 and rustc 1.100.1 (`windows-gnu`). Times are medians per call and include copying arguments and results. The two versions run in separate processes, after their results are compared.

| Case | Kind | Original | Rust | Speedup |
|---|---|--:|--:|--:|
| K-means, 20,000 points | Python, numeric, nested | 183 ms | 822 µs | 223.0× |
| Rolling z-score, 20,000 values | Python, numeric, nested | 139 ms | 2.0 ms | 67.8× |
| Cosine similarity, 180 × 180 | Python, numeric, nested | 110 ms | 2.1 ms | 52.8× |
| Matrix multiply, 140 × 140 | Python, numeric, nested | 135 ms | 2.9 ms | 46.6× |
| Clean 1,500 documents | Python, text, nested | 132 ms | 8.3 ms | 15.9× |
| BPE encode, 48,000 words | Python, collections, nested | 178 ms | 32.9 ms | 5.4× |
| Whole program, 150,000 lines | Python, standalone binary | 382 ms | 96.8 ms | 3.9× |
| Parse 60,000 log lines | Python, regex | 81.6 ms | 25.4 ms | 3.2× |
| Train BPE, 60 merges | Python, collections, nested | 23.7 ms | 7.6 ms | 3.1× |
| Encode 1,500 documents | Python, collections, nested | 46.8 ms | 18.1 ms | 2.6× |
| Aggregate 40,000 lines | Python, collections | 25.3 ms | 11.2 ms | 2.3× |
| TF-IDF, 800 documents | Python, collections, nested | 27.3 ms | 17.2 ms | 1.6× |
| Edit distance, 2,000 characters | TypeScript, numeric, nested | 31.8 ms | 11.3 ms | 2.8× |
| Nearest neighbours, 50,000 × 32 | TypeScript, numeric, `Float64Array` | 10.8 ms | 4.4 ms | 2.5× |
| Fuzzy search, 20,000 words | TypeScript, text | 13.9 ms | 7.3 ms | 1.9× |
| Term frequencies, 2,000 documents | TypeScript, collections | 24.8 ms | 13.9 ms | 1.8× |
| Summarize 30,000 orders | TypeScript, array of objects | 1.1 ms | 18.0 ms | 0.1× |

## What we learned

- Python number loops gain the most, because every intermediate number is an object.
- V8 already compiles hot loops, so JavaScript gains 2–3× at best here.
- Dictionaries and strings have to be copied across the boundary. That caps the gain.
- An array of JavaScript objects costs more to copy than a single pass over it saves. The Inspector marks such functions `KEEP IN ORIGINAL`.
