// tsc only emits JavaScript: copy the files the engine reads at run time.
import { cpSync } from "node:fs";
for (const f of ["py_ast.py", "rt.rs", "bench_harness.py", "bench_harness.mjs"]) cpSync(`src/engine/${f}`, `dist/engine/${f}`);
