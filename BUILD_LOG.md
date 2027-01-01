# Build log

What was built, in order, with the decisions and the bugs found on the way.

## Environment

Windows 11, 12 threads, Node 24.19.0, npm 11.17.0, Python 3.12.10, rustc and cargo 1.100.1, git 2.55, MinGW gcc 16.2. Not installed: the MSVC linker, maturin, wasm-pack, Docker, a wasm32 target. Ollama is installed but was not running.

- **The default Rust toolchain could not link**, because the MSVC build tools are missing. The installed `stable-x86_64-pc-windows-gnu` toolchain can. RUSTEEZ now detects this case itself.
- **No maturin or napi CLI.** RUSTEEZ builds with plain `cargo` and loads the library directly. The generated crates still work with both tools.

## Decisions

1. A CLI with a local web Studio. The alternatives are in [ARCHITECTURE.md](ARCHITECTURE.md).
2. A typed transpiler that refuses what it cannot translate, instead of templates or AI by default.
3. WebAssembly was left out: without the target installed it could not be tested.
4. Benchmarks compare results before they time anything.

## Steps

1. **Engine.** Python and Babel frontends, one syntax tree, type inference, Rust generation, bindings, patches, promotion.
2. **Differential tests.** Each function runs in the original language and as a compiled extension, with the same arguments.
3. **Demos and benchmarks.** 17 cases in 4 demos. One is slower in Rust and was kept as a counter-example.
4. **Studio.** Six tabs over a local HTTP API, tested in a browser on desktop and phone sizes.
5. **Real repositories.** axios, click, jinja, lodash, markupsafe, minbpe, requests and slugify were scanned and promoted, and every generated crate passed `cargo check`.
6. **Everyday idioms.** 47 Python and 40 TypeScript functions written the usual way, added to the differential tests.
7. **Verification.** `verify` and the Security console compare both versions on generated inputs. The whole test corpus runs through it.
8. **AI path.** Tested against a local stand-in server, including an answer that fails to compile and is repaired.

## Bugs found and fixed

| Found by | Bug |
|---|---|
| Real repositories | Endless recursion on unusual `zip` and `range` calls, two files with the same name colliding, constants that depend on other constants |
| Benchmarks | Speedup estimates were too high for strings and dictionaries; recalibrated |
| Browser | Promotion of the ML demo did not compile; empty original side in the diff; "Saved" message disappeared; page too wide on phones |
| Idiom tests | `reversed()` lost its order as a list; a user function called `range` replaced the engine's own helper; loop variables that are reassigned; nested index assignment; `None == value` raised instead of returning false; reading one past the end of a JS string threw |
| Generated inputs | A string index before the start returned the first character; a fractional power of a negative Python number became 0; fractional or negative JS indexes and array lengths were rounded instead of refused |
