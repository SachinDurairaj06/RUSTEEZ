// One component -> kernel crate, bindings and a reversible drop-in patch for the original file.
import type { Module } from "./ir.ts";
import { bindingCrate, format, type Binding, type Files } from "./crate.ts";
import { fnId, transpile, type Blocker } from "./transpile.ts";

export interface Rustified {
  crate: string; kind: Binding; exports: { id: string; name: string; rustName: string }[]; blocked: { id: string; reason: string; line?: number }[];
  files: Files; original: string; rust: string; rustFile: string | null; patches: { file: string; diff: string }[]; notes: string[]; build: string[]; engine: string;
}

/** Unified diff that inserts `added` after 1-based line `at`. */
export function insertDiff(file: string, source: string, inserts: { at: number; added: string[] }[]): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let shift = 0, out = `--- a/${file}\n+++ b/${file}\n`;
  // merge hunks whose context would overlap
  const groups: (typeof inserts)[] = [];
  for (const i of [...inserts].sort((a, b) => a.at - b.at)) { const g = groups.at(-1); if (g && i.at - g.at(-1)!.at <= 6) g.push(i); else groups.push([i]); }
  for (const g of groups) {
    const from = Math.max(1, g[0].at - 2), to = Math.min(lines.length, g.at(-1)!.at + 3), body: string[] = [];
    let n = 0;
    for (let l = from; l <= to; l++) { body.push(" " + lines[l - 1]); for (const i of g) if (i.at === l) { body.push(...i.added.map((a) => "+" + a)); n += i.added.length; } }
    out += `@@ -${from},${to - from + 1} +${from + shift},${to - from + 1 + n} @@\n${body.join("\n")}\n`;
    shift += n;
  }
  return out;
}

function shim(m: Module, names: string[], crate: string): string[] {
  if (m.lang === "python") return ["", "", "try:  # RUSTEEZ: use the compiled kernel when it is installed", `    from ${crate} import ${names.join(", ")}  # noqa: E402,F811`, "except ImportError:", "    pass"];
  const esm = /^\s*(import|export)\s/m.test(m.source), pkg = `./${crate}/index.js`;
  return ["", "// RUSTEEZ: use the compiled kernel when it is installed", "try {", ...(esm ? [`  const { createRequire } = await import("node:module");`, `  ({ ${names.join(", ")} } = createRequire(import.meta.url)("${pkg}"));`] : [`  ({ ${names.join(", ")} } = require("${pkg}"));`]), "} catch {}"];
}

export function patchesFor(mods: Module[], ids: string[], crate: string): { patches: { file: string; diff: string }[]; notes: string[] } {
  const patches: { file: string; diff: string }[] = [], notes: string[] = [];
  for (const m of mods) {
    const fs = m.funcs.filter((f) => ids.includes(fnId(m.file, f))), can = fs.filter((f) => f.reassignable);
    for (const f of fs) if (!f.reassignable) notes.push(`\`${f.name}\` is a \`const\`, so it cannot be rebound: import it from \`${crate}\` where it is used.`);
    if (can.length) patches.push({ file: m.file, diff: insertDiff(m.file, m.source, [{ at: Math.max(...can.map((f) => f.endLine)), added: shim(m, can.map((f) => f.name), crate) }]) });
  }
  return { patches, notes };
}

export function buildSteps(kind: Binding, crate: string): string[] {
  return kind === "pyo3" ? [`cd ${crate}`, "pip install maturin", "maturin develop --release"] : [`cd ${crate}`, "npm install", "npm run build"];
}

export async function rustify(mods: Module[], ids: string[], crate = "rusteez_native"): Promise<Rustified> {
  const lang = mods.find((m) => m.file === ids[0]?.split("::")[0])?.lang, same = mods.filter((m) => m.lang === lang);
  const t = transpile(same, { roots: ids }), c = bindingCrate(t, same, ids, crate);
  const files = c.exports.length ? await format(c.files) : {};
  const { patches, notes } = patchesFor(same, c.exports.map((e) => e.id), c.name);
  const main = ids[0]?.split("::")[0] ?? "", rustFile = `src/${same.find((m) => m.file === main)?.rust}.rs`;
  return {
    crate: c.name, kind: c.kind, exports: c.exports.map((e) => ({ id: e.id, name: e.name, rustName: e.rustName })),
    blocked: [...c.blocked].map(([id, b]: [string, Blocker]) => ({ id, ...b })), files,
    original: sourceOf(same, ids), rust: files[rustFile] ?? "", rustFile: files[rustFile] ? rustFile : null,
    patches, notes: [...t.notes, ...notes], build: buildSteps(c.kind, c.name), engine: "built-in",
  };
}

export function sourceOf(mods: Module[], ids: string[]): string {
  const out: string[] = [];
  for (const m of mods) {
    const lines = m.source.split(/\r?\n/);
    for (const f of [...m.funcs, ...m.classes.flatMap((c) => c.methods)]) if (ids.includes(fnId(m.file, f))) out.push(lines.slice(f.line - 1, f.endLine).join("\n"));
    for (const c of m.classes) if (ids.includes(`${m.file}::${c.name}`)) out.push(lines.slice(c.line - 1, c.endLine).join("\n"));
  }
  return out.join("\n\n\n");
}
