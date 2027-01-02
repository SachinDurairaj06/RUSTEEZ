<div align="center">

<img src="https://raw.githubusercontent.com/SachinDurairaj06/RUSTEEZ/main/docs/img/logo.svg" width="96" alt="RUSTEEZ logo">

# RUSTEEZ

**Find the slow parts of your Python or TypeScript. Port them to Rust. Prove the speedup.**<br>
Runs on your computer, needs no API key, and checks that the Rust version behaves like the original before it calls it a win.

[![CI](https://github.com/SachinDurairaj06/RUSTEEZ/actions/workflows/ci.yml/badge.svg)](https://github.com/SachinDurairaj06/RUSTEEZ/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-e8702a)
![Node 22.18+](https://img.shields.io/badge/node-22.18%2B-3c873a)
![Rust stable](https://img.shields.io/badge/rust-stable-b7410e)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-3776ab)

<img src="https://raw.githubusercontent.com/SachinDurairaj06/RUSTEEZ/main/docs/img/demo.gif" width="820" alt="One click on Race it: RUSTEEZ compiles four Python functions to Rust and times both versions. Cosine similarity ends 51 times faster, with the same result.">

<sub>A real run on a Windows 11 laptop. Compile time is cut. <a href="https://github.com/SachinDurairaj06/RUSTEEZ/releases/download/v0.1.0/rusteez-wide.mp4">Watch the 42-second video</a>.</sub>

</div>

## Quick start

```sh
npx rusteez
```

Or from source:

```sh
git clone https://github.com/SachinDurairaj06/RUSTEEZ.git
cd RUSTEEZ
npm install && npm start
```

The Studio opens at `http://localhost:4747`. Press **Race it** on a demo: RUSTEEZ ports the functions, compiles them, and times both versions on your machine. The first run also downloads and compiles the Rust dependencies. That took 24 seconds on the laptop below, without the download.

You need [Node](https://nodejs.org) 22.18 or newer. Python 3.9+ is needed to read Python code, and [Rust](https://rustup.rs) to compile and benchmark. Without Rust, RUSTEEZ still scans, ports and gives you the build commands. `npx rusteez doctor` shows what it found.

## Why RUSTEEZ?

Rewriting everything in Rust is a bad trade, and guessing which part to rewrite is not much better. RUSTEEZ answers three questions with your own code:

1. **What is slow, and why?** It parses real syntax trees and points at the line: nested loops, boxed numbers, quadratic string building.
2. **Is it worth porting?** Each component gets a severity, a priority and an expected range. Often the answer is *keep it*: I/O and calls into NumPy gain nothing.
3. **Did it work?** It loads the compiled port into the original runtime, compares results, and then times both.

## Features

- **Scanner.** A folder, pasted code, uploaded files or a Git URL. Python through its own `ast`, JavaScript and TypeScript through Babel.
- **Inspector.** Every component with severity 0–100, priority, expected speedup, effort and a reason, plus the call graph.
- **Rustify.** A PyO3 or NAPI-RS extension with bindings, and a patch that falls back to the original when the extension is missing.
- **Whole-project promotion.** A readiness score, a map from your dependencies to crates, and a Cargo project you can download.
- **Security console.** Runs the port and the original on hundreds of generated inputs, and records SHA-256 hashes of the source, the generated code, the library and every crate.
- **Benchmark Arena.** Latency, throughput and memory for the demos, for your own cases, or for arguments you type in.
- **An engine that says no.** Code it cannot translate exactly is refused, with the line and the reason.
- **Optional AI.** Claude, OpenAI or a local Ollama model can try what the engine refuses. Answers are compiled, and repaired from compiler errors.

| Inspector | Side by side |
|---|---|
| ![Inspector with severity, priority and findings](https://raw.githubusercontent.com/SachinDurairaj06/RUSTEEZ/main/docs/img/inspector.jpg) | ![Python next to the Rust port](https://raw.githubusercontent.com/SachinDurairaj06/RUSTEEZ/main/docs/img/diff.jpg) |

Press **Ctrl+K** in the Studio to jump to any view, demo or component.

## How the code keeps its integrity

Changing the language must not change the answer. RUSTEEZ builds a chain of evidence for each function, and you can see every link in the Security console.

<img src="https://raw.githubusercontent.com/SachinDurairaj06/RUSTEEZ/main/docs/img/security.jpg" width="820" alt="Security console: five verified steps and a grid of 400 compared inputs, all with the same result">

1. **Fingerprint the source.** A SHA-256 hash pins the code the port was made from.
2. **Translate without guessing.** What cannot be translated exactly is refused, with the line and the reason.
3. **Compile with safety rules on.** Ported code carries `#![forbid(unsafe_code)]`, and integer overflow stops the call instead of wrapping.
4. **Run both versions.** The original and the port get up to 400 generated inputs in the real Python or Node. One different result fails the port, and you see the input that caused it.
5. **Record the hashes.** Source, generated files, compiled library and crate checksums go into one manifest. `--manifest` tells you later whether the source has changed since.

```sh
npx rusteez verify ml-pipeline -c cosine_matrix -o evidence
npx rusteez verify ml-pipeline --manifest evidence/features.py_cosine_matrix.integrity.json
```

**Where it ends.** Testing finds differences; it does not prove that none exist, so add cases that look like your data. The binding layers (PyO3, NAPI-RS) and other crates contain unsafe code of their own. A hash shows that something changed, not who changed it: sign your releases, and run `cargo audit` for known vulnerabilities.

## Benchmarks

Medians on one Windows 11 laptop (12 threads, Python 3.12.10, Node 24.19, Rust 1.100), copying data across the language boundary included. Every case returned the same result in both versions. Run `npx rusteez bench ml-pipeline` to get your own numbers.

| Case | Original | Rust | Speedup |
|---|--:|--:|--:|
| K-means, 20,000 points (Python) | 181 ms | 0.85 ms | **213×** |
| Rolling z-score, 20,000 values (Python) | 141 ms | 2.2 ms | **65×** |
| Cosine similarity, 180 × 180 (Python) | 142 ms | 2.2 ms | **66×** |
| Matrix multiply, 140 × 140 (Python) | 161 ms | 3.5 ms | **46×** |
| Clean 1,500 documents (Python) | 147 ms | 8.4 ms | **17×** |
| BPE encode, 48,000 words (Python) | 203 ms | 39.2 ms | **5.2×** |
| Whole program, 150,000 lines (Python → binary) | 437 ms | 113 ms | **3.9×** |
| Parse 60,000 log lines with a regex (Python) | 81.8 ms | 24.8 ms | **3.3×** |
| Edit distance, 2,000 characters (TypeScript) | 35.7 ms | 12.2 ms | **2.9×** |
| Nearest neighbours, 50,000 × 32 (TypeScript) | 12.7 ms | 5.6 ms | **2.3×** |
| TF-IDF, 800 documents (Python) | 33.4 ms | 20.1 ms | **1.7×** |
| Summarize 30,000 orders (TypeScript) | 1.3 ms | 21.8 ms | **0.1×** |

The last row is there on purpose. Copying 30,000 objects out of V8 costs more than the work itself, so Rust loses, and the Inspector says to keep that one. The comparison is with plain Python loops: if NumPy already does the job, stay with NumPy. All 17 cases are in [docs/CALIBRATION.md](docs/CALIBRATION.md).

## Command line

```sh
npx rusteez scan path/to/project                       # what is slow, and why
npx rusteez inspect https://github.com/owner/repo      # score every component
npx rusteez rustify ml-pipeline -c clean_text -o out --check
npx rusteez promote access-report -o out --check       # the whole project as a crate
npx rusteez bench log-analytics                        # original against Rust
```

After `npm install -g rusteez` the command is just `rusteez`. To benchmark your own project, add a `rusteez.bench.json`; copy one from [demos](demos).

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
- **AI ports are compiled, not verified.** The Security console covers the built-in engine only. Test AI ports before you ship them.

## AI providers

Choose one under **Settings**, or copy `.env.example` to `.env`. For Claude:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

The component and its file are sent to the provider you choose; with Ollama they stay on your computer. The default Claude model, `claude-opus-5-6`, requires 30-day data retention; an organization with zero data retention needs to set another model, such as `claude-opus-5-5`. If Claude declines a request, Anthropic may route it to another Claude model.

## Security

The Studio listens only on your own computer and rejects requests from other websites. Cloned repositories are analyzed, never run. `bench` and `verify` run the code of the project you point them at, so use them on code you trust. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Roadmap

- Verification for AI ports and for whole promoted programs
- Inputs that shrink to the smallest failing example, and inputs guided by code coverage
- Signed manifests, and a GitHub Action that fails when source and port drift apart
- WebAssembly output for browsers
- NumPy arrays without a copy
- Simple classes and dataclass methods
- Generators
- Prebuilt packages on npm

## Contributing

Bug reports with a small function that ports wrongly are the most useful thing you can send. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Created by **Sachin Durairaj**. The Studio uses the [Geist](https://github.com/vercel/geist-font) fonts (SIL Open Font License) and [Phosphor](https://phosphoricons.com) icons (MIT).
