<div align="center">

<img src="docs/img/logo.svg" width="96" alt="RUSTEZ logo">

# RUSTEZ

**Find the slow parts of your Python or TypeScript. Port them to Rust. Prove the speedup.**<br>
One command, no API key, and every benchmark first checks that the Rust version returns the same result.

![License: MIT](https://img.shields.io/badge/license-MIT-e8702a)
![Node 22.18+](https://img.shields.io/badge/node-22.18%2B-3c873a)
![Rust stable](https://img.shields.io/badge/rust-stable-b7410e)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-3776ab)

<img src="docs/img/arena.jpg" width="820" alt="Benchmark Arena: k-means in Rust runs 211 times faster than in Python, with the same result">

</div>

## Quick start

From a clone of this repository:

```sh
npm install && npm start
```

The Studio opens at `http://localhost:4747`. Press **Race it** on a demo: RUSTEZ ports the functions, compiles them, and times both versions on your machine. The first run also downloads and compiles the Rust dependencies. That took 24 seconds on the laptop below, without the download.

You need [Node](https://nodejs.org) 22.18 or newer. Python 3.9+ is needed to read Python code, and [Rust](https://rustup.rs) to compile and benchmark. Without Rust, RUSTEZ still scans, ports and gives you the build commands. `npm run rustez doctor` shows what it found.

## Why RUSTEZ?

Rewriting everything in Rust is a bad trade, and guessing which part to rewrite is not much better. RUSTEZ answers three questions with your own code:

1. **What is slow, and why?** It parses real syntax trees and points at the line: nested loops, boxed numbers, quadratic string building.
2. **Is it worth porting?** Each component gets a severity, a priority and an expected range. Often the answer is *keep it*: I/O and calls into NumPy gain nothing.
3. **Did it work?** It loads the compiled port into the original runtime, compares results, and then times both.

## Features

- **Scanner.** A folder, pasted code, uploaded files or a Git URL. Python through its own `ast`, JavaScript and TypeScript through Babel.
- **Inspector.** Every component with severity 0–100, priority, expected speedup, effort and a reason, plus the call graph.
- **Rustify.** A PyO3 or NAPI-RS extension with bindings, and a patch that falls back to the original when the extension is missing.
- **Whole-project promotion.** A readiness score, a map from your dependencies to crates, and a Cargo project you can download.
- **Benchmark Arena.** Latency, throughput and memory for the demos, for your own cases, or for arguments you type in.
- **An engine that says no.** Code it cannot translate exactly is refused, with the line and the reason.
- **Optional AI.** Claude, OpenAI or a local Ollama model can try what the engine refuses. Answers are compiled, and repaired from compiler errors.

| Inspector | Side by side |
|---|---|
| ![Inspector with severity, priority and findings](docs/img/inspector.jpg) | ![Python next to the Rust port](docs/img/diff.jpg) |

## Benchmarks

Medians on one Windows 11 laptop (12 threads, Python 3.12.10, Node 24.19, Rust 1.100), copying data across the language boundary included. Every case returned the same result in both versions. Run `npm run rustez bench ml-pipeline` to get your own numbers.

| Case | Original | Rust | Speedup |
|---|--:|--:|--:|
| K-means, 20,000 points (Python) | 183 ms | 0.82 ms | **223×** |
| Rolling z-score, 20,000 values (Python) | 139 ms | 2.0 ms | **68×** |
| Cosine similarity, 180 × 180 (Python) | 110 ms | 2.1 ms | **53×** |
| Matrix multiply, 140 × 140 (Python) | 135 ms | 2.9 ms | **47×** |
| Clean 1,500 documents (Python) | 132 ms | 8.3 ms | **16×** |
| BPE encode, 48,000 words (Python) | 178 ms | 32.9 ms | **5.4×** |
| Whole program, 150,000 lines (Python → binary) | 382 ms | 96.8 ms | **3.9×** |
| Parse 60,000 log lines with a regex (Python) | 81.6 ms | 25.4 ms | **3.2×** |
| Edit distance, 2,000 characters (TypeScript) | 31.8 ms | 11.3 ms | **2.8×** |
| Nearest neighbours, 50,000 × 32 (TypeScript) | 10.8 ms | 4.4 ms | **2.5×** |
| TF-IDF, 800 documents (Python) | 27.3 ms | 17.2 ms | **1.6×** |
| Summarize 30,000 orders (TypeScript) | 1.1 ms | 18.0 ms | **0.1×** |

The last row is there on purpose. Copying 30,000 objects out of V8 costs more than the work itself, so Rust loses, and the Inspector says to keep that one. The comparison is with plain Python loops: if NumPy already does the job, stay with NumPy. All 17 cases are in [docs/CALIBRATION.md](docs/CALIBRATION.md).

## Command line

```sh
npm run rustez scan path/to/project                       # what is slow, and why
npm run rustez inspect https://github.com/owner/repo      # score every component
npm run rustez -- rustify ml-pipeline -c clean_text -o out --check
npm run rustez -- promote access-report -o out --check    # the whole project as a crate
npm run rustez bench log-analytics                        # original against Rust
```

After `npm run build && npm link` the command is just `rustez`. To benchmark your own project, add a `rustez.bench.json`; copy one from [demos](demos).

## How it works

```mermaid
flowchart LR
  A[Python] -->|ast| IR
  B[JS / TS] -->|Babel| IR
  IR[Shared syntax tree] --> S[Analyzer and Inspector]
  IR --> T[Type inference] --> G[Rust generator]
  G -->|exact| C[PyO3 / NAPI-RS crate]
  G -->|refused| AI[Optional AI provider] --> C
  C --> K[cargo check] --> R[Compare results, then time both]
  S & R --> U[CLI and Studio]
```

The design and its trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

## What it does not do

- **It ports functions, not frameworks.** The built-in engine handles typed algorithmic code. On object-heavy libraries such as click, jinja or requests it ports only about 1% of functions, and says so. Use it on hot functions there.
- **Classes, async code and generators are refused**, as are most third-party calls.
- **Arguments are copied.** A function that changes its argument in place cannot be exported.
- **A few edge cases differ, and fail loudly.** An integer past 64 bits raises `OverflowError` instead of growing. Custom exceptions arrive as `RuntimeError`. The [full list](ARCHITECTURE.md#where-rust-and-the-original-differ) is short.
- **AI ports are compiled, not verified.** Test them before you ship them.

## AI providers

Choose one under **Settings**, or copy `.env.example` to `.env`. For Claude:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

The component and its file are sent to the provider you choose; with Ollama they stay on your computer. The default Claude model, `claude-opus-5-6`, requires 30-day data retention; an organization with zero data retention needs to set another model, such as `claude-opus-5-5`. If Claude declines a request, Anthropic may route it to another Claude model.

## Security

The Studio listens only on your own computer and rejects requests from other websites. Cloned repositories are analyzed, never run. `bench` runs the code of the project you point it at, so use it on code you trust.

## Roadmap

- WebAssembly output for browsers
- NumPy arrays without a copy
- Simple classes and dataclass methods
- Generators
- Prebuilt packages on npm

## Contributing

Bug reports with a small function that ports wrongly are the most useful thing you can send. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Created by **Sachin Durairaj**.
