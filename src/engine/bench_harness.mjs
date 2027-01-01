// Runs one benchmark variant in a fresh process: original or compiled. Last stdout line is JSON.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

/** First difference between two results, or null. Floats may differ by rounding in the last bits. */
function differs(a, b, path = "result") {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b) || a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b), 1e-3) ? null : `${path}: ${a} != ${b}`;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const x = Object.keys(a), y = Object.keys(b);
    if (Array.isArray(a) !== Array.isArray(b) || x.length !== y.length) return `${path}: shape differs`;
    for (const k of x) { if (!(k in b)) return `${path}.${k} is missing`; const d = differs(a[k], b[k], `${path}.${k}`); if (d) return d; }
    return null;
  }
  return a === b || (a == null && b == null) ? null : `${path}: ${String(a).slice(0, 80)} != ${String(b).slice(0, 80)}`;
}

const WORDS = ["the", "Rust", "a1", "GET /api 200", "x=y&z", "naïve", "日本", "--", "don't", "3.14", "-7", " ", "\t", "\n", ",", "<b>", "{}"];
/** mulberry32: small, seeded, and the same on every machine. */
function random(seed) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let i = 0; i < 4; i++) next();
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int, pick: (xs) => xs[int(0, xs.length - 1)] };
}
/** A random value of an inferred type. */
function make(t, r, size) {
  const many = (n, f) => Array.from({ length: n }, f), half = (size >> 1) + 1;
  switch (t.t) {
    case "int": return r.pick([0, 1, 2, -1, r.int(0, size), r.int(-size, 2 * size)]);
    case "float": return r.pick([0, 1, 2, r.int(0, size), r.int(-size, size), (r.next() - 0.5) * size]);
    case "bool": return r.next() < 0.5;
    case "char": return r.pick([..."abcXYZ019 .,-_ñ"]);
    case "str": return many(r.int(0, size), () => r.pick([r.pick(WORDS), r.pick([..."abcdefgh"]), String(r.int(0, 99))])).join(r.pick(["", " "]));
    case "none": return undefined;
    case "opt": return r.next() < 0.3 ? undefined : make(t.e, r, size);
    case "tuple": return t.es.map((x) => make(x, r, size));
    case "dict": return Object.fromEntries(many(r.int(0, size), () => [make(t.k, r, half), make(t.v, r, half)]));
    case "list": {
      const n = r.int(0, size);
      if (t.buf) return Float64Array.from(many(n, () => make(t.e, r, size)));
      if (t.e.t === "list" && r.next() < 0.7) { const m = r.int(1, size); return many(n, () => many(m, () => make(t.e.e, r, half))); }
      return many(n, () => make(t.e, r, t.e.t === "float" || t.e.t === "int" ? size : half));
    }
    case "rec": return Object.fromEntries(spec.records.find((x) => x.name === t.name).fields.map((f) => [f.name, make(f.ann, r, half)]).filter(([, v]) => v !== undefined));
  }
  throw new Error(`no generator for ${t.t}`);
}
/** A smaller, changed copy of a realistic argument. */
function vary(v, r, size) {
  if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < 1e4 ? r.int(Math.min(0, v), Math.max(0, v)) : v * r.pick([1, -1, 0, r.next()]);
  if (typeof v === "string") { const i = r.int(0, v.length); return v.slice(i, i + 8 * size) + r.pick(["", r.pick(WORDS)]); }
  if (v instanceof Float64Array) { const i = r.int(0, v.length); return v.slice(i, i + 2 * size); }
  if (Array.isArray(v)) { const i = r.int(0, v.length); return v.slice(i, i + 2 * size).map((x) => r.next() < 0.3 ? vary(x, r, size) : x); }
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, vary(x, r, size)]));
  return v;
}
/** Calls both versions with the same generated inputs. One JSON line per call, so a hang loses only that call. */
function fuzz(original, compiled, args) {
  const beat = new Int32Array(new SharedArrayBuffer(4)), pause = new Int32Array(new SharedArrayBuffer(4));
  // on Linux and macOS a full pipe takes part of a write or throws EAGAIN
  const say = (v) => {
    for (let b = Buffer.from(JSON.stringify(v) + "\n"); b.length;) {
      try { b = b.subarray(writeSync(1, b)); } catch (e) { if (e.code !== "EAGAIN") throw e; Atomics.wait(pause, 0, 0, 1); }
    }
  };
  // a worker, because nothing on this thread runs while a call loops forever
  const dog = new Worker(`const { workerData: b } = require("node:worker_threads"); for (;;) { const v = Atomics.load(b, 0); if (Atomics.wait(b, 0, v, 2000) === "timed-out") process.kill(process.pid, "SIGKILL"); }`, { eval: true, workerData: beat });
  const tick = () => { Atomics.add(beat, 0, 1); Atomics.notify(beat, 0); };
  const call = (fn, a) => { try { return { v: fn(...structuredClone(a)) }; } catch (e) { return { e: String(e?.message ?? e).slice(0, 120) }; } };
  const start = performance.now();
  let cap = 24;
  for (let i = spec.from; i < spec.runs && performance.now() - start < spec.budget * 1000; i++) {
    const r = random(spec.seed + i), size = Math.min(cap, 2 + Math.floor(i / 10));
    const a = args.length && r.next() < 0.6 ? args.map((x) => vary(x, r, size)) : spec.types.map((t) => make(t, r, size));
    say({ i, start: true });
    tick();
    const t = performance.now(), x = call(original, a), y = call(compiled, a);
    if (performance.now() - t > 50) cap = Math.max(3, size >> 1);
    tick();
    let out, why = null;
    if ("v" in x && "v" in y) { why = differs(x.v, y.v); out = why ? "differs" : "same"; }
    else if ("e" in x && "e" in y) out = "error";
    else if ("v" in x) { out = "stopped"; why = y.e; }
    else { out = "differs"; why = `the original threw ${x.e}, the port returned ${String(JSON.stringify(y.v)).slice(0, 80)}`; }
    say({ i, out, why, ...(out === "differs" || out === "stopped" ? { args: JSON.stringify(a, (_k, v) => v instanceof Float64Array ? [...v] : v).slice(0, 300) } : {}) });
  }
  void dog.terminate();
}

const spec = JSON.parse(process.argv[2]);
const ns = await import(pathToFileURL(join(resolve(spec.root), spec.file)).href);
const mod = { ...(ns.default && typeof ns.default === "object" ? ns.default : {}), ...ns };
delete mod.default;
const original = mod[spec.function];
if (typeof original !== "function") throw new Error(`${spec.file} does not export ${spec.function}`);
if (spec.fixtures) Object.assign(mod, await import(pathToFileURL(join(resolve(spec.root), spec.fixtures)).href));
const made = !spec.setup ? [] : new Function(...Object.keys(mod), `return (${spec.setup});`)(...Object.values(mod));
const args = Array.isArray(made) ? made : [made];
const compiled = spec.variant === "original" ? null : createRequire(import.meta.url)(join(spec.artifact, `${spec.crate}.node`))[spec.function];
if (spec.variant === "verify") {
  const copy = structuredClone(args);
  console.log(JSON.stringify({ difference: differs(original(...args), compiled(...copy)) }));
} else if (spec.variant === "fuzz") fuzz(original, compiled, args);
else {
  const fn = compiled ?? original;
  for (let i = 0; i < 3; i++) fn(...args); // let the JIT settle
  const samples = [], start = performance.now();
  while (samples.length < 3 || (performance.now() - start < spec.budget * 1000 && samples.length < 60)) {
    const t = performance.now();
    fn(...args);
    samples.push(performance.now() - t);
  }
  console.log(JSON.stringify({ samples, peakKb: process.resourceUsage().maxRSS }));
}
