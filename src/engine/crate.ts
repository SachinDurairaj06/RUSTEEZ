// Turns transpiled modules into compilable crates: PyO3, NAPI-RS or standalone.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Expr, Module, RecordDef, Type } from "./ir.ts";
import type { Blocker, PortedFn, Transpiled } from "./transpile.ts";
import { walkT } from "./transpile.ts";
import { ident, isCopy, rustStr, show } from "./types.ts";
import { cacheDir, cargo, detectToolchain, run } from "./toolchain.ts";

export type Files = Record<string, string>;
export type Binding = "pyo3" | "napi";
const RT = readFileSync(join(import.meta.dirname, "rt.rs"), "utf8");

export function rustType(t: Type): string {
  switch (t.t) {
    case "int": return "i64"; case "float": return "f64"; case "bool": return "bool"; case "str": return "String"; case "char": return "char"; case "none": return "()";
    case "list": return `Vec<${rustType(t.e)}>`;
    case "set": return `Set<${rustType(t.e)}>`;
    case "dict": return `Dict<${rustType(t.k)}, ${rustType(t.v)}>`;
    case "tuple": return `(${t.es.map(rustType).join(", ")})`;
    case "opt": return `Option<${rustType(t.e)}>`;
    case "rec": return t.name;
  }
  throw new Error(`no Rust type for ${show(t)}`);
}

export function recordsFile(records: RecordDef[], kind: Binding | "none"): string {
  const derive = `#[derive(Clone, Debug, Default, PartialEq${kind === "pyo3" ? ", pyo3::FromPyObject" : ""})]`;
  const items = records.map((r) => `${kind === "napi" ? "#[napi_derive::napi(object)]\n" : ""}${derive}\npub struct ${r.name} {\n${r.fields.map((f) =>
    `${kind === "napi" ? `    #[napi(js_name = "${f.name}")]\n` : ""}    pub ${ident(f.name)}: ${rustType(f.ann!)},`).join("\n")}\n}`);
  const body = items.join("\n\n");
  const uses = ["Dict", "Set"].filter((x) => new RegExp(`\\b${x}<`).test(body));
  return `//! Record types shared by the ported modules.\n#![allow(non_snake_case)]\n${uses.length ? `use crate::rt::{${uses.join(", ")}};\n` : ""}\n${body}\n`;
}

/** Type and conversions at the language boundary. */
function boundary(t: Type, kind: Binding): { ty: string; into: (c: string) => string; from: (c: string) => string } {
  const id = (c: string) => c;
  const same = { ty: rustType(t), into: id, from: id };
  if (t.t === "char" && kind === "napi") return { ty: "String", into: (c) => `${c}.chars().next().unwrap_or_default()`, from: (c) => `${c}.to_string()` };
  if (t.t === "set") { const e = boundary(t.e, kind); return { ty: `std::collections::HashSet<${e.ty}>`, into: (c) => `${c}.into_iter().map(|v| ${e.into("v")}).collect()`, from: (c) => `${c}.into_iter().map(|v| ${e.from("v")}).collect()` }; }
  if (t.t === "list" || t.t === "opt") {
    const e = boundary(t.e, kind);
    if (e.ty === rustType(t.e)) return same;
    return t.t === "list"
      ? { ty: `Vec<${e.ty}>`, into: (c) => `${c}.into_iter().map(|v| ${e.into("v")}).collect()`, from: (c) => `${c}.into_iter().map(|v| ${e.from("v")}).collect()` }
      : { ty: `Option<${e.ty}>`, into: (c) => `${c}.map(|v| ${e.into("v")})`, from: (c) => `${c}.map(|v| ${e.from("v")})` };
  }
  return same;
}

/** Why a ported kernel still cannot be exported, if it cannot. */
export function exportBlocker(f: PortedFn, kind: Binding, records: RecordDef[] = []): string | null {
  if (f.mutates.length) return `changes its argument \`${f.mutates[0]}\` in place, and arguments are copied at the FFI boundary`;
  let why: string | null = null;
  const look = (t: Type, ret: boolean) => walkT(t, (x) => {
    if (x.t === "list" && x.dq) why = "a deque cannot cross the FFI boundary; pass or return a list";
    if (x.t === "match" || x.t === "regex") why = "regex objects cannot cross the FFI boundary";
    if (kind === "pyo3" && ret && x.t === "rec") why = `returns \`${x.name}\` instances; return tuples or dicts instead`;
    if (kind === "napi" && x.t === "set") why = "a JS Set cannot cross the FFI boundary; pass an array";
    if (kind === "napi" && x.t === "dict" && (x.d === "map" || x.k.t !== "str")) why = "a JS Map cannot cross the FFI boundary; pass an array or a plain object";
    if (kind === "napi" && x.t === "rec") records.find((r) => r.name === x.name)?.fields.forEach((fl) => walkT(fl.ann!, (y) => { if (y.t === "set" || y.t === "char" || (y.t === "dict" && y.d === "map")) why = `\`${x.name}.${fl.name}\` cannot cross the FFI boundary`; }));
  });
  f.params.forEach((p) => look(p.type, false));
  look(f.ret, true);
  return why;
}

const PY_GUARD = `/// Run a kernel without the GIL and turn a Rust panic into the matching Python exception.
fn guard<T: Send>(py: Python<'_>, f: impl FnOnce() -> T + Send) -> PyResult<T> {
    use pyo3::exceptions::*;
    static QUIET: std::sync::Once = std::sync::Once::new();
    QUIET.call_once(|| std::panic::set_hook(Box::new(|_| {})));
    py.detach(|| std::panic::catch_unwind(std::panic::AssertUnwindSafe(f))).map_err(|p| {
        let msg = p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
        let (kind, text) = msg.split_once(": ").unwrap_or(("", &msg));
        match kind {
            "ValueError" => PyValueError::new_err(text.to_string()),
            "StopIteration" => PyStopIteration::new_err(text.to_string()),
            "KeyError" => PyKeyError::new_err(text.to_string()),
            "IndexError" => PyIndexError::new_err(text.to_string()),
            "TypeError" => PyTypeError::new_err(text.to_string()),
            "ZeroDivisionError" => PyZeroDivisionError::new_err(text.to_string()),
            "OverflowError" => PyOverflowError::new_err(text.to_string()),
            "AssertionError" => PyAssertionError::new_err(text.to_string()),
            "NotImplementedError" => PyNotImplementedError::new_err(text.to_string()),
            "RuntimeError" => PyRuntimeError::new_err(text.to_string()),
            _ if msg.contains("no entry found for key") => PyKeyError::new_err(msg),
            _ if msg.contains("overflow") => PyOverflowError::new_err(format!("{msg} (the port uses 64-bit integers)")),
            _ if msg.contains("index out of bounds") => PyIndexError::new_err(msg),
            _ => PyRuntimeError::new_err(msg),
        }
    })
}`;

function literal(d: Expr | null, t: Type): string | null {
  if (!d) return null;
  const inner = t.t === "opt" ? t.e : t, some = (c: string) => t.t === "opt" ? `Some(${c})` : c;
  if (d.k === "none") return "None";
  if (d.k === "bool") return some(String(d.v));
  if (d.k === "num") return some(inner.t === "float" && !d.float ? `${d.v}.0` : d.v);
  if (d.k === "str") return some(`${rustStr(d.v)}.to_string()`);
  if (d.k === "un" && d.op === "-" && d.e.k === "num") { const x = literal(d.e, inner); return x && some(`-${x}`); }
  return null;
}

export function deps(t: Transpiled): string {
  return `indexmap = "2"\nahash = "0.8"\nmimalloc = { version = "0.1", default-features = false, optional = true }\n${t.usesRegex ? 'regex = "1"\n' : ""}`;
}
export const PROFILE = `[features]
default = ["mimalloc"]
# Fast allocator for string-heavy code. Its build needs a C compiler: use --no-default-features without one.
mimalloc = ["dep:mimalloc"]

[profile.release]
opt-level = 3
lto = "thin"
codegen-units = 1
# Python integers never wrap: fail loudly instead of returning a wrong number.
overflow-checks = true
`;

/** The source's own unused loop variables and overwritten values carry over, so they are not worth a warning. */
export const ALLOW = "#![allow(unused_variables, unused_assignments)]";

/** macOS refuses Python's symbols at link time unless told that the interpreter provides them. maturin does the same. */
export const PYO3_BUILD = `fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-cdylib-link-arg=-undefined");
        println!("cargo:rustc-cdylib-link-arg=dynamic_lookup");
    }
}
`;
export const NAPI_BUILD = `fn main() {
    // napi-build looks for libnode.dll on windows-gnu, where symbols resolve at load time instead.
    let gnu = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu") && std::env::var_os("CARGO_CFG_WINDOWS").is_some();
    if !gnu {
        napi_build::setup();
    }
}
`;

export interface BindingCrate { name: string; kind: Binding; files: Files; exports: PortedFn[]; blocked: Map<string, Blocker> }

/** Crate exposing `want` (function ids) to Python or Node. */
export function bindingCrate(t: Transpiled, mods: Module[], want: string[], name: string): BindingCrate {
  const kind: Binding = mods.find((m) => m.file === want[0]?.split("::")[0])?.lang === "js" ? "napi" : "pyo3";
  if (t.modules.has(name)) name += "_rs";
  const blocked = new Map<string, Blocker>(), exports: PortedFn[] = [];
  for (const id of want) {
    const f = t.ported.find((p) => p.id === id);
    if (!f) { blocked.set(id, t.failed.get(id) ?? { reason: "not found" }); continue; }
    const why = exportBlocker(f, kind, t.records) ?? (exports.some((x) => x.name === f.name) ? "another exported function has the same name" : null);
    if (why) blocked.set(id, { reason: why, line: f.line }); else exports.push(f);
  }
  const fns = exports.map((f) => {
    const src = mods.find((m) => m.file === f.file)!.funcs.find((x) => x.name === f.name)!;
    const ps = f.params.map((p, i) => ({ n: ident(p.name), t: p.type, b: kind === "napi" && src.params[i].buf ? { ty: "Float64ArraySlice", into: (c: string) => c, from: (c: string) => c } : boundary(p.type, kind), d: literal(src.params[i].def, p.type) }));
    const pre = ps.filter((p) => p.b.ty !== rustType(p.t) && p.b.ty !== "Float64ArraySlice").map((p) => `let ${p.n}: ${rustType(p.t)} = ${p.b.into(p.n)};`);
    const args = ps.map((p) => isCopy(p.t) ? p.n : `&${p.n}`).join(", ");
    const r = boundary(f.ret, kind), callee = `${f.mod}::${f.rustName}(${args})`;
    const conv = r.ty !== rustType(f.ret);
    if (kind === "pyo3") {
      const sig = ps.some((p) => p.d !== null) ? `#[pyo3(signature = (${ps.map((p) => p.d === null ? p.n : `${p.n}=${p.d}`).join(", ")}))]\n` : "";
      return `#[pyfunction(name = "${f.name}")]\n${sig}fn ${f.rustName}(py: Python<'_>${ps.map((p) => `, ${p.n}: ${p.b.ty}`).join("")}) -> PyResult<${r.ty}> {\n    ${[...pre, conv ? `guard(py, move || ${callee}).map(|v| ${r.from("v")})` : `guard(py, move || ${callee})`].join("\n    ")}\n}`;
    }
    const defs = ps.filter((p) => p.d !== null && p.t.t !== "opt").map((p) => `let ${p.n} = ${p.n}.unwrap_or(${p.d});`);
    return `#[napi(js_name = "${f.name}", catch_unwind)]\npub fn ${f.rustName}(${ps.map((p) => `${p.n}: ${p.d !== null && p.t.t !== "opt" ? `Option<${p.b.ty}>` : p.b.ty}`).join(", ")})${f.ret.t === "none" ? "" : ` -> ${r.ty}`} {\n    ${[...defs, ...pre, conv ? `let v = ${callee};\n    ${r.from("v")}` : callee].join("\n    ")}\n}`;
  });
  const modsDecl = [...t.modules.keys()].map((m) => `mod ${m};`).join("\n") + (t.records.length ? "\nmod records;" : "") + "\nmod rt;";
  const buf = fns.some((f) => f.includes("Float64ArraySlice")) ? "use napi::bindgen_prelude::Float64ArraySlice;\n" : "";
  const uses = ["Dict", "Set"].filter((x) => fns.some((f) => new RegExp(`\\b${x}<`).test(f)));
  const extra = `${buf}${uses.length ? `use rt::{${uses.join(", ")}};\n` : ""}${t.records.some((r) => fns.some((f) => new RegExp(`\\b${r.name}\\b`).test(f))) ? "use records::*;\n" : ""}`;
  const lib = kind === "pyo3"
    ? `//! PyO3 bindings generated by RUSTEEZ. Build and install with \`maturin develop --release\`.\n${ALLOW}\nuse pyo3::prelude::*;\n${extra}\n${modsDecl}\n\n${PY_GUARD}\n\n${fns.join("\n\n")}\n\n#[pymodule]\nfn ${name}(m: &Bound<'_, PyModule>) -> PyResult<()> {\n${exports.map((f) => `    m.add_function(wrap_pyfunction!(${f.rustName}, m)?)?;`).join("\n")}\n    Ok(())\n}\n`
    : `//! NAPI-RS bindings generated by RUSTEEZ. Build with \`npx @napi-rs/cli build --release\`.\n#![allow(non_snake_case)]\n${ALLOW}\nuse napi_derive::napi;\n${extra}\n${modsDecl}\n\n${fns.join("\n\n")}\n`;
  const files: Files = {
    "Cargo.toml": `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\ncrate-type = ["cdylib"]\n\n[dependencies]\n${deps(t)}${kind === "pyo3" ? 'pyo3 = { version = "0.30", features = ["extension-module", "indexmap"] }\n' : 'napi = { version = "3", features = ["napi8", "object_indexmap"] }\nnapi-derive = "3"\n\n[build-dependencies]\nnapi-build = "2"\n'}\n${PROFILE}`,
    "src/lib.rs": lib,
    ...Object.fromEntries([...t.modules].map(([m, c]) => [`src/${m}.rs`, c])),
    ...(t.records.length ? { "src/records.rs": recordsFile(t.records, kind) } : {}),
    "src/rt.rs": RT,
    ...(kind === "pyo3"
      ? { "build.rs": PYO3_BUILD, "pyproject.toml": `[build-system]\nrequires = ["maturin>=1.7,<2"]\nbuild-backend = "maturin"\n\n[project]\nname = "${name}"\nversion = "0.1.0"\nrequires-python = ">=3.9"\n\n[tool.maturin]\nfeatures = ["pyo3/extension-module"]\n` }
      : {
        "build.rs": NAPI_BUILD,
        "package.json": JSON.stringify({ name: name.replace(/_/g, "-"), version: "0.1.0", main: "index.js", types: "index.d.ts", napi: { binaryName: name }, scripts: { build: "napi build --platform --release" }, devDependencies: { "@napi-rs/cli": "^3" } }, null, 2) + "\n",
      }),
  };
  return { name, kind, files, exports, blocked };
}
export { RT };

// ---------------------------------------------------------------- compiling
export function writeFiles(dir: string, files: Files): void {
  for (const [p, c] of Object.entries(files)) {
    const f = join(dir, p);
    mkdirSync(dirname(f), { recursive: true });
    if (!existsSync(f) || readFileSync(f, "utf8") !== c) writeFileSync(f, c); // keep mtimes so cargo can skip work
  }
}

/** rustfmt when it is installed; the input otherwise. */
export async function format(files: Files): Promise<Files> {
  const rs = Object.keys(files).filter((f) => f.endsWith(".rs") && f !== "src/rt.rs");
  const dir = mkdtempSync(join(cacheDir(), "fmt-"));
  try {
    writeFiles(dir, Object.fromEntries(rs.map((f) => [f.replace(/\//g, "__"), files[f]])));
    // one file at a time through --config skip_children is nightly-only, so format flat copies instead
    await Promise.all(rs.map((f) => run("rustfmt", ["--edition", "2021", "--config", "max_width=110", f.replace(/\//g, "__")], { cwd: dir })));
    return { ...files, ...Object.fromEntries(rs.map((f) => [f, readFileSync(join(dir, f.replace(/\//g, "__")), "utf8").replace(/\r\n/g, "\n")])) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface CompileStatus { status: "ok" | "error" | "unavailable"; output: string; ms: number; command: string }

/** Stable directory per crate name, so repeated checks are incremental. */
export const crateDir = (name: string): string => join(cacheDir(), "crates", name);

export async function compile(name: string, files: Files, mode: "check" | "build"): Promise<CompileStatus> {
  const tc = await detectToolchain();
  const command = mode === "check" ? "cargo check --release" : "cargo build --release";
  if (!tc.cargo || (mode === "build" && !tc.canLink)) return { status: "unavailable", output: tc.note, ms: 0, command };
  const dir = crateDir(name);
  rmSync(join(dir, "src"), { recursive: true, force: true });
  writeFiles(dir, files);
  const r = await cargo([mode, "--release", "--quiet", ...(tc.cc ? [] : ["--no-default-features"])], dir);
  return { status: r.code === 0 ? "ok" : "error", output: r.stderr.trim(), ms: r.ms, command };
}
