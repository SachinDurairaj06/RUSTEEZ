// Whole-project promotion: readiness score, dependency map and a standalone Rust crate.
import { TEST_RE } from "./parse.ts";
import type { Module } from "./ir.ts";
import { MAIN, fnId, transpile } from "./transpile.ts";
import { PROFILE, RT, deps, format, recordsFile, type Files } from "./crate.ts";
import { sourceOf } from "./rustify.ts";
import { snake } from "./types.ts";

export type DepStatus = "built in" | "crate" | "partial" | "no equivalent";
export interface Dep { module: string; rust: string; status: DepStatus; note: string; usedIn: string[] }
export interface Promotion {
  name: string; score: number; verdict: "READY" | "MOSTLY READY" | "PARTIAL" | "KEEP HYBRID"; summary: string;
  ported: { id: string; name: string; file: string; loc: number }[]; unported: { id: string; name: string; file: string; loc: number; reason: string; line?: number }[];
  deps: Dep[]; files: Files; pairs: { original: string; rust: string; source: string; code: string }[]; runnable: boolean; entry: string | null; notes: string[];
}

const D = (rust: string, status: DepStatus, note = ""): [string, DepStatus, string] => [rust, status, note];
const MAP: Record<string, [string, DepStatus, string]> = {
  // Python standard library
  re: D("regex", "crate", "no lookaround or back-references"), math: D("std f64 methods", "built in"), sys: D("std::env, std::process", "built in"), os: D("std::env, std::fs", "built in"), pathlib: D("std::path", "built in"),
  collections: D("indexmap + std::collections", "crate", "keeps insertion order"), json: D("serde_json", "crate", "define structs for typed speed"), csv: D("csv", "crate"), typing: D("the type system", "built in"), dataclasses: D("struct + derive", "built in"),
  datetime: D("chrono", "crate"), time: D("std::time", "built in"), random: D("rand", "crate", "different random stream"), hashlib: D("sha2, md-5", "crate"), argparse: D("clap", "crate"), logging: D("tracing", "crate"), threading: D("std::thread, rayon", "crate"), multiprocessing: D("rayon", "crate"),
  asyncio: D("tokio", "crate"), sqlite3: D("rusqlite", "crate"), functools: D("closures, cached", "partial"), itertools: D("itertools", "crate"), heapq: D("std::collections::BinaryHeap", "built in"), subprocess: D("std::process::Command", "built in"), statistics: D("statrs", "crate"), struct: D("byteorder", "crate"), uuid: D("uuid", "crate"), string: D("char methods", "built in"), __future__: D("not needed", "built in"), abc: D("traits", "built in"), enum: D("enum", "built in"),
  ast: D("rustpython-parser", "crate"), codecs: D("encoding_rs", "crate"), contextlib: D("Drop guards", "partial"), inspect: D("no runtime reflection", "no equivalent"), importlib: D("no dynamic import", "no equivalent"), types: D("the type system", "built in"), warnings: D("tracing", "crate"), textwrap: D("textwrap", "crate"), io: D("std::io", "built in"), shutil: D("std::fs, fs_extra", "crate"), tempfile: D("tempfile", "crate"), operator: D("closures, std::ops", "built in"), copy: D("Clone", "built in"), urllib: D("url, reqwest", "crate"), socket: D("std::net", "built in"),
  bisect: D("slice::partition_point", "built in"), decimal: D("rust_decimal", "crate"), fractions: D("num-rational", "crate"), secrets: D("rand", "crate"), base64: D("base64", "crate"), zlib: D("flate2", "crate"), gzip: D("flate2", "crate"), queue: D("std::sync::mpsc", "built in"), pickle: D("serde + postcard", "partial", "cannot read existing pickles"), traceback: D("std::backtrace", "built in"), signal: D("signal-hook", "crate"), platform: D("std::env::consts", "built in"), glob: D("glob", "crate"), fnmatch: D("globset", "crate"), html: D("html-escape", "crate"), email: D("lettre", "partial", "sending, not parsing"), errno: D("std::io::ErrorKind", "built in"), weakref: D("std::rc::Weak", "built in"), array: D("Vec", "built in"), unicodedata: D("unicode-normalization", "crate"), locale: D("sys-locale", "partial"), stat: D("std::fs::Metadata", "built in"), builtins: D("std", "built in"), _typeshed: D("the type system", "built in"), typing_extensions: D("the type system", "built in"),
  // Python packages
  numpy: D("ndarray", "crate", "no lazy broadcasting rules"), pandas: D("polars", "crate", "expression API instead of row apply"), scipy: D("nalgebra, statrs", "partial"), sklearn: D("linfa", "partial", "fewer estimators"), torch: D("tch, candle", "partial", "keep training in Python"), tensorflow: D("tensorflow (bindings)", "partial"), transformers: D("candle-transformers", "partial", "subset of architectures"), tokenizers: D("tokenizers", "crate", "already written in Rust"), onnxruntime: D("ort", "crate"),
  requests: D("reqwest", "crate"), httpx: D("reqwest", "crate"), aiohttp: D("reqwest, axum", "crate"), fastapi: D("axum", "crate"), flask: D("axum", "crate"), django: D("no direct equivalent", "no equivalent", "axum + sqlx + askama cover parts"), uvicorn: D("axum (hyper)", "crate"), pydantic: D("serde + validator", "crate"), sqlalchemy: D("sqlx, sea-orm", "crate"), psycopg2: D("sqlx", "crate"), redis: D("redis", "crate"), celery: D("apalis", "partial"), click: D("clap", "crate"), yaml: D("serde_yaml_ng", "crate"), bs4: D("scraper", "crate"), PIL: D("image", "crate"), cv2: D("opencv (bindings)", "partial"), matplotlib: D("plotters", "partial"), boto3: D("aws-sdk-*", "crate"),
  // Node
  util: D("std", "partial"), stream: D("tokio::io", "crate"), events: D("tokio::sync::broadcast", "crate"), url: D("url", "crate"), buffer: D("Vec<u8>, bytes", "built in"), assert: D("assert!", "built in"),
  fs: D("std::fs", "built in"), path: D("std::path", "built in"), http: D("axum", "crate"), crypto: D("sha2, ring", "crate"), child_process: D("std::process::Command", "built in"), worker_threads: D("std::thread, rayon", "crate"), express: D("axum, actix-web", "crate"), fastify: D("axum", "crate"), axios: D("reqwest", "crate"), "node-fetch": D("reqwest", "crate"), lodash: D("std iterators, itertools", "built in"), zod: D("serde + validator", "crate"), pg: D("sqlx", "crate"), ioredis: D("redis", "crate"), ws: D("tokio-tungstenite", "crate"), commander: D("clap", "crate"), yargs: D("clap", "crate"), dotenv: D("dotenvy", "crate"), react: D("leptos, dioxus", "no equivalent", "keep the UI in JavaScript"), prisma: D("sea-orm, sqlx", "partial"),
};

function dependencyMap(mods: Module[]): Dep[] {
  const out = new Map<string, Dep>(), local = new Set(mods.flatMap((m) => m.file.replace(/\.\w+$/, "").split("/")));
  for (const m of mods) for (const i of m.imports) {
    if (i.module.startsWith(".")) continue;
    const raw = i.module.replace(/^node:/, ""), key = m.lang === "python" ? raw.split(".")[0] : raw.startsWith("@") ? raw : raw.split("/")[0];
    if (local.has(key)) continue;
    const [rust, status, note] = Object.hasOwn(MAP, key) ? MAP[key] : D("none known", "no equivalent", "not in the equivalence table, search crates.io");
    const d = out.get(key) ?? { module: key, rust, status, note, usedIn: [] };
    if (!d.usedIn.includes(m.file)) d.usedIn.push(m.file);
    out.set(key, d);
  }
  const rank = { "no equivalent": 0, partial: 1, crate: 2, "built in": 3 };
  return [...out.values()].sort((a, b) => rank[a.status] - rank[b.status] || (a.module < b.module ? -1 : 1));
}

/** The module whose top level starts the program. */
function findEntry(mods: Module[]): Module | null {
  const guarded = mods.filter((m) => m.main.length);
  if (guarded.length) return guarded.find((m) => /(^|\/)(main|app|cli|__main__)\.\w+$/.test(m.file)) ?? guarded[0];
  const top = mods.filter((m) => m.top.length);
  return top.find((m) => /(^|\/)(main|index|app|cli)\.\w+$/.test(m.file)) ?? (mods.length === 1 ? top[0] ?? null : null);
}

export async function promote(all: Module[], project: string): Promise<Promotion> {
  const ok = all.filter((m) => !m.error), count = (l: string) => ok.filter((m) => m.lang === l).reduce((a, m) => a + m.source.length, 0);
  const lang = count("python") >= count("js") ? "python" : "js";
  const isTest = (m: Module) => TEST_RE.test(m.file);
  const entry = findEntry(ok.filter((m) => m.lang === lang && !isTest(m)));
  const mods = ok.filter((m) => m.lang === lang && !isTest(m)).map((m): Module => ({ ...m, main: m === entry ? (m.main.length ? m.main : m.top) : [] }));
  const t = transpile(mods, { standalone: true }), base = snake(project.replace(/\.\w+$/, "")).replace(/_+$/, "") || "app", name = /^(std|core|alloc|test|proc_macro|build|deps|examples|incremental)$/.test(base) ? `${base}_app` : base;

  const fns = mods.flatMap((m) => [...m.funcs, ...m.classes.flatMap((c) => c.methods)].map((f) => ({ id: fnId(m.file, f), name: f.cls ? `${f.cls}.${f.name}` : f.name, file: m.file, loc: f.endLine - f.line + 1 })));
  const ported = fns.filter((f) => t.ported.some((p) => p.id === f.id));
  const unported = fns.filter((f) => !ported.includes(f)).map((f) => ({ ...f, reason: t.failed.get(f.id)?.reason ?? "unknown", line: t.failed.get(f.id)?.line }));
  const mainFn = t.ported.find((p) => p.name === MAIN), mainFail = [...t.failed].find(([id]) => id.endsWith(`::${MAIN}`));
  const dependencies = dependencyMap(mods);

  const loc = (xs: { loc: number }[]) => xs.reduce((a, x) => a + x.loc, 0), total = loc(fns) || 1;
  const code = loc(ported) / total;
  const depScore = dependencies.length ? dependencies.reduce((a, d) => a + ({ "built in": 1, crate: 0.9, partial: 0.4, "no equivalent": 0 })[d.status], 0) / dependencies.length : 1;
  const runnable = !!mainFn && !unported.length;
  const score = runnable ? 100 : Math.min(99, Math.round(100 * (0.75 * code + 0.25 * depScore)) - (entry && !mainFn ? 5 : 0));
  const verdict = runnable || score >= 95 ? "READY" : score >= 70 ? "MOSTLY READY" : score >= 40 ? "PARTIAL" : "KEEP HYBRID";

  // functions the engine could not port become typed-in-later stubs that carry their source
  const modules = new Map(t.modules);
  for (const m of mods) {
    const bad = unported.filter((f) => f.file === m.file);
    if (!bad.length) continue;
    const k = m.rust, seen = new Set<string>();
    const stubs = bad.map((f) => {
      let n = snake(f.name).replace(/_+/g, "_").replace(/^_|_$/g, "") || "f";
      for (let i = 2; seen.has(n); i++) n = `${n.replace(/_\d+$/, "")}_${i}`;
      seen.add(n);
      const src = sourceOf([m], [f.id]).split("\n").map((l) => `// ${l}`.trimEnd()).join("\n");
      return `/// TODO(rusteez): \`${f.name}\` (${m.file}) was not ported: ${f.reason.replace(/\n/g, " ")}.\npub fn ${n}_todo() {\n    todo!("port ${f.name}")\n}\n${src}`;
    });
    modules.set(k, `${modules.get(k) ?? `//! Scaffold for \`${m.file}\` by RUSTEEZ.\n`}\n${stubs.join("\n\n")}\n`);
  }
  const mainCode = mainFn
    ? `//! Entry point, promoted from \`${entry!.file}\` by RUSTEEZ.\n\nfn main() {\n    // report errors like a command-line tool: one line on stderr and exit code 1\n    std::panic::set_hook(Box::new(|p| {\n        let msg = p.payload().downcast_ref::<String>().cloned().or_else(|| p.payload().downcast_ref::<&str>().map(|s| s.to_string()));\n        eprintln!("{}", msg.unwrap_or_else(|| p.to_string()));\n        std::process::exit(1);\n    }));\n    ${name}::${mainFn.mod}::${mainFn.rustName}();\n}\n`
    : `//! RUSTEEZ scaffold. ${entry ? `The entry point of \`${entry.file}\` was not ported: ${mainFail?.[1].reason ?? "it calls functions that were not ported"}.` : "The source project has no single entry point."}\n\nfn main() {\n    println!("${name}: ${ported.length} of ${fns.length} functions ported. See README_MIGRATION.md.");\n}\n`;
  const files = await format({
    "Cargo.toml": `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${deps(t)}\n${PROFILE}`,
    "src/main.rs": mainCode,
    "src/lib.rs": `//! \`${project}\` promoted to Rust by RUSTEEZ.\n${lang === "js" ? "#![allow(non_snake_case, unused_assignments)] // locals keep their JavaScript names\n" : ""}${[...modules.keys()].map((m) => `pub mod ${m};`).join("\n")}\n${t.records.length ? "pub mod records;\n" : ""}pub mod rt;\n`,
    ...Object.fromEntries([...modules].map(([m, c]) => [`src/${m}.rs`, c])),
    ...(t.records.length ? { "src/records.rs": recordsFile(t.records, "none") } : {}),
    "src/rt.rs": RT,
    ".gitignore": "target/\n",
  });
  const summary = runnable ? `All ${fns.length} functions and the entry point port automatically. The crate builds into a standalone binary.`
    : verdict === "KEEP HYBRID" ? `Only ${ported.length} of ${fns.length} functions port automatically. Keep the application as it is and move its hot components with Rustify.`
    : `${ported.length} of ${fns.length} functions (${Math.round(code * 100)}% of the code) port automatically. ${unported.length} need manual work or an AI provider.`;
  const p: Promotion = {
    name, score, verdict, summary, ported, unported, deps: dependencies, files, runnable, entry: entry?.file ?? null, notes: t.notes,
    pairs: mods.filter((m) => files[`src/${m.rust}.rs`]).map((m) => ({ original: m.file, rust: `src/${m.rust}.rs`, source: m.source, code: files[`src/${m.rust}.rs`] })),
  };
  files["README_MIGRATION.md"] = readme(p, project);
  return p;
}

function readme(p: Promotion, project: string): string {
  const row = (xs: string[]) => `| ${xs.map((x) => x.replace(/\|/g, "\\|")).join(" | ")} |`;
  return [`# ${project}: migration to Rust`, "", `Generated by RUSTEEZ. **Readiness: ${p.score}/100 (${p.verdict}).** ${p.summary}`, "", "## Build", "", "```sh", "cargo build --release", ...(p.runnable ? [`./target/release/${p.name}`] : []), "```", "",
    "## Files", "", row(["Original", "Rust"]), row(["---", "---"]), ...p.pairs.map((x) => row([`\`${x.original}\``, `\`${x.rust}\``])), "",
    "## Dependencies", "", ...(p.deps.length ? [row(["Import", "Rust", "Status", "Note"]), row(["---", "---", "---", "---"]), ...p.deps.map((d) => row([`\`${d.module}\``, d.rust, d.status, d.note]))] : ["None."]), "",
    "## Still to do", "", ...(p.unported.length ? p.unported.map((u) => `- [ ] \`${u.name}\` in \`${u.file}\`${u.line ? ` (line ${u.line})` : ""}: ${u.reason}`) : ["Nothing: every function was ported."]), "",
    "## Semantics to know about", "", "- Integers are 64-bit. Overflow panics instead of growing or wrapping.", "- Uncaught errors print one line to stderr and exit with code 1.", ...p.notes.map((n) => `- ${n}`), ""].join("\n");
}
