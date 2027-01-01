# Architecture

RUSTEEZ is one Node package: a command line tool and a local web Studio on top of the same engine.

## Why a CLI with a local Studio

| Option | For | Against |
|---|---|---|
| **CLI and local Studio** (chosen) | Reads local folders, runs the real `cargo`, `python` and `node`, keeps code on the machine | Needs Node |
| Hosted web app | Nothing to install | Has to upload private code and run untrusted builds |
| Editor extension | Close to the code | One editor, little room for graphs and diffs |
| Written in Rust | One binary | Would need its own parsers for two languages, where CPython's `ast` and Babel already are the reference |

There are two runtime dependencies, `@babel/parser` and `@anthropic-ai/sdk`. The server is `node:http`. The Studio is React, bundled at build time.

## The pipeline

| Stage | File | Job |
|---|---|---|
| Load | `src/engine/project.ts` | Folder, files, demo or shallow Git clone, with size limits |
| Parse | `py_ast.py`, `js_ast.ts`, `parse.ts` | Python's `ast` and Babel, both lowered to the tree in `ir.ts` |
| Analyze | `analyze.ts` | Loop depth, growth, findings tied to lines, call graph |
| Inspect | `inspect.ts` | Category, severity, priority, expected range, reason |
| Transpile | `types.ts`, `flow.ts`, `transpile.ts` | Infer types to a fixed point, decide ownership, generate Rust |
| Package | `crate.ts`, `rustify.ts`, `promote.ts` | Bindings, patches, Cargo projects, `cargo check` |
| Runtime | `rt.rs` | Python and JavaScript semantics that Rust lacks: floor division, number formatting, UTF-16 |
| Measure | `bench.ts`, `bench_harness.*` | Compare results, then time each version in its own process |
| Verify | `verify.ts`, `bench_harness.*` | Run both versions on generated inputs, hash source, code, library and crates |
| AI | `llm.ts` | Ask a provider, compile, send compiler errors back, at most three rounds |

`src/cli.ts` and `src/server/server.ts` are thin layers over these. `web/` only talks to the server.

## Decisions

**Refuse instead of guess.** The generator throws `Unsupported` with a line and a reason whenever it has no exact translation. A wrong port that compiles is worse than no port. An unexpected internal error is turned into a refusal too.

**Types come from use.** Annotations are trusted when present. Without them, types are inferred from literals, operations and callers. If that does not settle on one type, the function is refused.

**The Inspector knows when Rust loses.** I/O, calls into native libraries and JavaScript functions that take arrays of objects are marked `KEEP IN ORIGINAL`.

**Verification separates a wrong answer from a stop.** `verify` generates inputs from the inferred types and by changing the arguments of a benchmark case. The seed comes from the source hash, so a run can be repeated. Each input ends as *same*, *both raised*, *port stopped*, *skipped* (over 2 seconds) or *different*. Only *different* fails a port, because nothing else can put a wrong value into your program. Fewer than 20 equal results count as inconclusive, not as a pass.

**Patches only add lines.** The generated patch imports the Rust function after the original definition and keeps the original when the extension is missing. Removing the extension restores the old behaviour.

**Allocator.** Generated crates use `mimalloc`, because the Windows allocator dominated string-heavy ports. It needs a C compiler; build with `--no-default-features` to leave it out.

**Windows linking.** If the default Rust toolchain cannot link, because the MSVC build tools are missing, RUSTEEZ looks for an installed `windows-gnu` toolchain and uses that.

## Where Rust and the original differ

| Case | Original | Port |
|---|---|---|
| Python `int` past 64 bits | Grows | Raises `OverflowError` |
| Python float `x ** 2` overflow | Raises `OverflowError` | Returns `inf` |
| `sum([])` of floats | `0` | `0.0` |
| Custom Python exception classes | Their own type | `RuntimeError` with the same message |
| Python regex `$` | Also matches before a final newline | Matches only at the end |
| JS `Math.floor` of `NaN`, infinity or more than 9.2e18 | Returns it | Throws |
| JS string cut inside a surrogate pair | Half a character | Throws |
| JS index or array length that is negative or a fraction | `undefined`, or throws | Throws |
| JS read past the end of an array | `undefined` | Throws, unless the code tests for it |

## Security

- The server binds to the loopback address, checks `Host` and `Origin`, accepts only JSON and sends a strict content policy.
- API keys are stored in `~/.rusteez/settings.json` and never sent back to the browser.
- Cloned repositories are parsed but never run. `bench` and `verify` do run the project they are given. Generated inputs reach only functions that the engine could port, and those cannot write files, start processes or use the network.
- Ported modules and the runtime forbid `unsafe`. The bindings in `lib.rs` are expanded from PyO3 and NAPI-RS macros, which do use it.
- Source code given to an AI provider is marked as data. Dependency lines in its answer are limited to registry versions, so an answer cannot add a Git or path dependency. `cargo check` can still run a dependency's build script.

## Tests

- `test/engine.test.ts`: analysis, scoring, refusals, patches applied with `git`, ZIP files opened by Python.
- `test/server.test.ts`: the HTTP API, including requests from other origins.
- `test/ai.test.ts`: both OpenAI-style and Ollama providers against a stand-in server, including the repair loop.
- `test/native.test.ts`: about 200 Python and TypeScript functions compiled and called with the same arguments as the originals, comparing results and errors. Every function that can be exported is then called with up to 150 generated inputs. A deliberately wrong port has to be caught. All demos must compile, as an extension and as a whole project.
