// Real benchmarks: compile the port, load it into the original runtime, check equal results, then time both.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { bindingCrate, compile, type Files } from "./crate.ts";
import type { Module, RecordDef } from "./ir.ts";
import { UserError } from "./project.ts";
import { promote } from "./promote.ts";
import { transpile, type PortedFn } from "./transpile.ts";
import { cacheDir, detectToolchain, findPython, run } from "./toolchain.ts";

export interface BenchCase { name: string; file: string; function?: string; /** expression for the argument tuple/array, evaluated inside the module */ setup?: string; /** extra JS module whose exports `setup` may use */ fixtures?: string; /** whole-program case */ app?: string[]; items?: number; unit?: string }
export interface Side { medianMs: number; minMs: number; samples: number[]; peakKb: number | null }
export interface BenchResult {
  case: string; file: string; function: string | null; mode: "ffi" | "process"; original: Side; rust: Side; speedup: number;
  verified: boolean; difference: string | null; items: number | null; unit: string | null; runtime: string; buildMs: number;
}
export const SPEC = "rusteez.bench.json";

export function readCases(root: string): BenchCase[] {
  const p = join(root, SPEC);
  if (!existsSync(p)) return [];
  let v: any;
  try { v = JSON.parse(readFileSync(p, "utf8")); } catch (e: any) { throw new UserError(`${SPEC} is not valid JSON: ${e.message}`); }
  if (!Array.isArray(v?.cases) || !v.cases.every((c: any) => typeof c.name === "string" && typeof c.file === "string" && (Array.isArray(c.app) || (typeof c.function === "string" && typeof c.setup === "string")))) throw new UserError(`${SPEC} needs "cases": [{ name, file, function, setup }]`);
  return v.cases;
}

const side = (r: { samples: number[]; peakKb: number | null }): Side => {
  const s = [...r.samples].sort((a, b) => a - b);
  return { medianMs: s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2, minMs: s[0], samples: r.samples, peakKb: r.peakKb };
};

export async function runBench(root: string, mods: Module[], c: BenchCase, log: (s: string) => void = () => {}, budget = 1.2): Promise<BenchResult> {
  const tc = await detectToolchain();
  if (!tc.canLink) throw new UserError(`Benchmarks compile real Rust code, and this machine cannot yet. ${tc.note}`);
  const m = mods.find((x) => x.file === c.file);
  if (!m) throw new UserError(`${c.file} is not part of this project`);
  return c.app ? runApp(root, mods, m, c, log) : runKernel(root, mods, m, c, log, budget);
}

export interface Kernel { crate: string; artifact: string; binary: string; ms: number; files: Files; fn: PortedFn; records: RecordDef[] }
/** Port one function, build it and put the library where its runtime can load it. */
export async function buildKernel(root: string, mods: Module[], m: Module, fn: string, log: (s: string) => void): Promise<Kernel> {
  const id = `${m.file}::${fn}`, py = m.lang === "python", same = mods.filter((x) => x.lang === m.lang);
  const name = `rz_${createHash("sha256").update(root + id).digest("hex").slice(0, 10)}`; // one crate dir per benchmark keeps rebuilds incremental
  log(`Porting ${fn} to Rust`);
  const t = transpile(same, { roots: [id] }), b = bindingCrate(t, same, [id], name);
  const bad = b.blocked.get(id);
  if (bad) throw new UserError(`\`${fn}\` cannot be ported: ${bad.reason}${bad.line ? ` (line ${bad.line})` : ""}`);
  log("Compiling with cargo build --release");
  const built = await compile(name, b.files, "build");
  if (built.status !== "ok") throw new Error(`The generated crate did not compile:\n${built.output}`);
  const lib = process.platform === "win32" ? `${name}.dll` : process.platform === "darwin" ? `lib${name}.dylib` : `lib${name}.so`;
  // a loaded library cannot be overwritten on Windows, so each build gets its own folder
  const art = join(cacheDir(), "artifacts", `${name}-${createHash("sha256").update(JSON.stringify(b.files)).digest("hex").slice(0, 8)}`);
  mkdirSync(art, { recursive: true });
  const dest = join(art, `${name}${py ? (process.platform === "win32" ? ".pyd" : ".so") : ".node"}`);
  if (!existsSync(dest)) copyFileSync(join(cacheDir(), "target", "release", lib), dest);
  return { crate: name, artifact: art, binary: dest, ms: built.ms, files: b.files, fn: b.exports[0], records: t.records };
}
export const HARNESS_ENV = { PYTHONDONTWRITEBYTECODE: "1", NODE_NO_WARNINGS: "1", PYTHONIOENCODING: "utf-8" };
export const harness = (py: boolean): string => join(import.meta.dirname, py ? "bench_harness.py" : "bench_harness.mjs");

async function runKernel(root: string, mods: Module[], m: Module, c: BenchCase, log: (s: string) => void, budget: number): Promise<BenchResult> {
  const py = m.lang === "python", k = await buildKernel(root, mods, m, c.function!, log);
  const go = async (variant: string): Promise<any> => {
    const spec = JSON.stringify({ root, file: c.file, function: c.function, setup: c.setup, fixtures: c.fixtures, variant, artifact: k.artifact, crate: k.crate, budget });
    const r = await run(py ? (await findPython())! : process.execPath, [harness(py), spec], { cwd: root, timeoutMs: 300_000, env: HARNESS_ENV });
    if (r.code !== 0) throw new Error(`The ${variant} run failed: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  };
  log("Checking that both versions return the same result");
  const { difference } = await go("verify");
  // timed one after the other on purpose: parallel runs would disturb each other
  log(`Timing ${py ? "Python" : "Node"}`);
  const original = side(await go("original"));
  log("Timing Rust");
  const rust = side(await go("rust"));
  return { case: c.name, file: c.file, function: c.function!, mode: "ffi", original, rust, speedup: original.medianMs / rust.medianMs, verified: difference === null, difference, items: c.items ?? null, unit: c.unit ?? null, runtime: py ? (await detectToolchain()).python ?? "Python" : `Node ${process.version}`, buildMs: k.ms };
}

async function runApp(root: string, mods: Module[], m: Module, c: BenchCase, log: (s: string) => void): Promise<BenchResult> {
  log("Promoting the whole program to Rust");
  const name = `app_${createHash("sha256").update(root + c.file).digest("hex").slice(0, 10)}`, p = await promote(mods, name);
  if (!p.runnable) throw new UserError(`The program is not fully portable yet: ${p.unported.map((u) => `${u.name} (${u.reason})`).join("; ") || "no portable entry point"}`);
  log("Compiling with cargo build --release");
  const built = await compile(name, p.files, "build");
  if (built.status !== "ok") throw new Error(`The generated crate did not compile:\n${built.output}`);
  const py = m.lang === "python", exe = join(cacheDir(), "target", "release", name + (process.platform === "win32" ? ".exe" : ""));
  const host = py ? (await findPython())! : process.execPath, env = { PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8", NODE_NO_WARNINGS: "1" };
  const exec = async (rust: boolean) => {
    const r = await run(rust ? exe : host, [...(rust ? [] : [c.file]), ...c.app!], { cwd: root, env, timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`${rust ? "The Rust binary" : c.file} exited with ${r.code}: ${r.stderr.trim().split("\n").at(-1)}`);
    return { out: r.stdout.replace(/\r\n/g, "\n"), ms: r.ms };
  };
  const time = async (rust: boolean) => {
    await exec(rust);
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) samples.push((await exec(rust)).ms);
    return side({ samples, peakKb: null });
  };
  log("Checking that both programs print the same output");
  const a = (await exec(false)).out.split("\n"), b = (await exec(true)).out.split("\n"), i = a.findIndex((l, k) => l !== b[k]);
  const difference = i >= 0 ? `line ${i + 1}: ${JSON.stringify(a[i])} != ${JSON.stringify(b[i])}` : a.length !== b.length ? "different number of lines" : null;
  log(`Timing ${py ? "Python" : "Node"}`);
  const original = await time(false);
  log("Timing Rust");
  const rust = await time(true);
  return { case: c.name, file: c.file, function: null, mode: "process", original, rust, speedup: original.medianMs / rust.medianMs, verified: difference === null, difference, items: c.items ?? null, unit: c.unit ?? null, runtime: py ? (await detectToolchain()).python ?? "Python" : `Node ${process.version}`, buildMs: built.ms };
}
