// Runs one benchmark variant in a fresh process: original or compiled. Last stdout line is JSON.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

const spec = JSON.parse(process.argv[2]);
const ns = await import(pathToFileURL(join(resolve(spec.root), spec.file)).href);
const mod = { ...(ns.default && typeof ns.default === "object" ? ns.default : {}), ...ns };
delete mod.default;
const original = mod[spec.function];
if (typeof original !== "function") throw new Error(`${spec.file} does not export ${spec.function}`);
if (spec.fixtures) Object.assign(mod, await import(pathToFileURL(join(resolve(spec.root), spec.fixtures)).href));
const made = new Function(...Object.keys(mod), `return (${spec.setup});`)(...Object.values(mod));
const args = Array.isArray(made) ? made : [made];
const compiled = spec.variant === "original" ? null : createRequire(import.meta.url)(join(spec.artifact, `${spec.crate}.node`))[spec.function];
if (spec.variant === "verify") {
  const copy = structuredClone(args);
  console.log(JSON.stringify({ difference: differs(original(...args), compiled(...copy)) }));
} else {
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
