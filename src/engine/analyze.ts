// Static hot-path analysis: what is slow, why, and how much of that Rust can fix.
import { dotted, walk, type Expr, type Func, type Lang, type Module, type Stmt } from "./ir.ts";
import { fnId } from "./transpile.ts";

export type FindingKind = "nested-loop" | "loop" | "numeric" | "chars" | "string-build" | "membership" | "dict" | "regex" | "json" | "hash" | "sort" | "shift" | "recursion" | "rows" | "io" | "native" | "gpu" | "alloc";
export interface Finding { kind: FindingKind; line: number; title: string; why: string; points: number }
export type Profile = "numeric" | "string" | "collections" | "regex" | "native" | "io" | "glue";
export interface FnReport {
  id: string; file: string; name: string; cls: string | null; lang: Lang; line: number; endLine: number; loc: number;
  score: number; loopDepth: number; effectiveDepth: number; complexity: string; profile: Profile;
  findings: Finding[]; calls: string[]; libs: string[]; calledInLoop: boolean;
}

const GPU = /^(torch|tensorflow|keras|jax|cupy|transformers|onnxruntime|@tensorflow)\b/;
const NATIVE = /^(numpy|scipy|pandas|polars|sklearn|PIL|cv2|pyarrow|xgboost|lightgbm|sharp)\b/;
const IO = /^(open|requests|httpx|urllib|aiohttp|socket|subprocess|sqlite3|psycopg2?|pymongo|redis|boto3|time\.sleep|fs|http|https|child_process|axios|pg|fetch|node-fetch|ioredis|mongoose)\b/;
const HASH = /^(hashlib|hmac|crypto|zlib|binascii|bcrypt)\b/;
const JSONL = /^(json|JSON|pickle|yaml|ujson|orjson|csv)\b/;
const RE_LIB = /^re\./;
const STR_M = new Set("split strip lower upper replace startswith endswith join find splitlines isalpha isdigit isalnum isspace toLowerCase toUpperCase charCodeAt charAt substring trim padStart".split(" "));
const ROWS = new Set(["iterrows", "itertuples", "apply", "applymap"]);

function resolveLib(m: Module, e: Expr): string {
  const d = dotted(e).replace(/^#/, "");
  if (!d) return "";
  const [head, ...rest] = d.split("."), imp = m.imports.find((i) => i.as === head);
  return imp ? [imp.module.replace(/^node:/, ""), ...(imp.name ? [imp.name] : []), ...rest].join(".") : d;
}

interface Raw { m: Module; f: Func; id: string; depth: number; findings: Finding[]; calls: { id: string; depth: number }[]; /** the deepest loop */ loopLine: number; libs: Set<string>; ops: Record<string, number>; selfCalls: number }

export function analyze(mods: Module[]): FnReport[] {
  const ok = mods.filter((m) => !m.error), raws = new Map<string, Raw>();
  for (const m of ok) for (const f of [...m.funcs, ...m.classes.flatMap((c) => c.methods)]) { const r = scan(m, f, ok); raws.set(r.id, r); }
  const hot = new Set<string>();
  for (const r of raws.values()) for (const c of r.calls) if (c.depth > 0 && c.id !== r.id) hot.add(c.id);
  const eff = (id: string, seen: Set<string>): number => {
    const r = raws.get(id);
    if (!r || seen.has(id)) return 0;
    const s = new Set(seen).add(id);
    return Math.max(r.depth, ...r.calls.map((c) => c.depth + eff(c.id, s)));
  };
  return [...raws.values()].map((r) => report(r, eff(r.id, new Set()), hot.has(r.id))).sort((a, b) => b.score - a.score);
}

function findTarget(m: Module, f: Func, e: Expr, mods: Module[]): string | null {
  const d = dotted(e);
  if (!d) return e.k === "attr" && !(e.e.k === "call" && dotted(e.e.fn) === "super") ? method(e.name, mods) : null;
  const parts = d.split(".");
  if ((parts[0] === "self" || parts[0] === "this") && parts.length === 2 && f.cls) return m.classes.find((c) => c.name === f.cls)?.methods.some((x) => x.name === parts[1]) ? `${m.file}::${f.cls}.${parts[1]}` : null;
  const local = (mod: Module, n: string) => mod.funcs.some((x) => x.name === n) ? `${mod.file}::${n}` : mod.classes.some((c) => c.name === n) ? `${mod.file}::${n}.__init__` : null;
  if (parts.length === 1) { const l = local(m, d); if (l) return l; }
  const imp = m.imports.find((i) => i.as === parts[0]);
  if (imp) {
    const tail = imp.module.replace(/^\.+\/?/, "").replace(/\.\w+$/, (x) => m.lang === "js" ? "" : x).split(/[./]/).at(-1)!;
    const mod = mods.find((x) => x.lang === m.lang && x.file.replace(/\.\w+$/, "").split("/").at(-1) === tail);
    if (mod) return local(mod, imp.name ?? parts[1] ?? "");
    return null;
  }
  return parts.length === 2 ? method(parts[1], mods) : null;
}
/** `obj.method()` with an unknown receiver: resolve only when one class in the project has that method. */
function method(name: string, mods: Module[]): string | null {
  const hits = mods.flatMap((m) => m.classes.filter((c) => c.methods.some((x) => x.name === name)).map((c) => `${m.file}::${c.name}.${name}`));
  return hits.length === 1 && !STR_M.has(name) && !["get", "append", "push", "map", "filter", "set", "add", "items", "pop"].includes(name) ? hits[0] : null;
}

function scan(m: Module, f: Func, mods: Module[]): Raw {
  const id = fnId(m.file, f), py = m.lang === "python";
  const r: Raw = { m, f, id, depth: 0, loopLine: f.line, findings: [], calls: [], libs: new Set(), ops: {}, selfCalls: 0 };
  const seen = new Set<string>();
  const add = (kind: FindingKind, line: number, title: string, why: string, points: number) => {
    if (seen.has(kind)) return; // one finding per pattern: the first place it happens
    seen.add(kind);
    r.findings.push({ kind, line, title, why, points });
  };
  const op = (k: string, d: number) => { if (d > 0) r.ops[k] = (r.ops[k] ?? 0) + 3 ** Math.min(d, 4); };
  const lists = new Set<string>(), strs = new Set<string>();
  f.params.forEach((p) => { if (p.ann?.t === "list") lists.add(p.name); if (p.ann?.t === "str") strs.add(p.name); });
  walk(f.body, (n) => { if (n.k === "assign" && n.target.k === "name") { if (n.value.k === "list" || (n.value.k === "comp" && n.value.kind === "list")) lists.add(n.target.id); if (n.value.k === "str" || n.value.k === "fstr") strs.add(n.target.id); } });

  // connections, sessions and cursors: methods on them wait on I/O too
  const handles = new Set<string>();
  walk(f.body, (n) => { if (n.k === "assign" && n.target.k === "name" && n.value.k === "call") { const lib = resolveLib(m, n.value.fn), head = dotted(n.value.fn).split(".")[0]; if ((m.imports.some((i) => i.as === head) && IO.test(lib)) || handles.has(head)) handles.add(n.target.id); } });

  const deepen = (d: number, line: number) => { if (d > r.depth) { r.depth = d; r.loopLine = line; } };
  const expr = (e: Expr | null, d: number): void => {
    if (!e) return;
    const line = e.line ?? f.line;
    switch (e.k) {
      case "comp": {
        let x = d;
        for (const g of e.gens) { expr(g.iter, x); x++; deepen(x, line); g.ifs.forEach((c) => expr(c, x)); }
        op("alloc", d + 1); expr(e.elt, x); if (e.val) expr(e.val, x);
        return;
      }
      case "reduce": expr(e.iter, d); expr(e.init, d); deepen(d + 1, line); expr(e.body, d + 1); return;
      case "block": stmts(e.body, d); return;
      case "bin": op(["+", "-", "*", "/", "//", "%", "**", "&", "|", "^", "<<", ">>", ">>>"].includes(e.op) ? "numeric" : "other", d); break;
      case "index": op("index", d); if (e.e.k === "name" && strs.has(e.e.id) && d > 0) { op("string", d); add("chars", line, "Character-by-character string access", py ? "Every `s[i]` allocates a one-character `str` object." : "Indexing builds a one-character string per step.", 10); } break;
      case "cmp":
        if ((e.op === "in" || e.op === "notin") && e.r.k === "name" && lists.has(e.r.id) && d > 0) add("membership", line, "List membership test inside a loop", `\`in ${e.r.id}\` scans the whole list each time, so the loop is quadratic. A hash set fixes it in any language.`, 12);
        op("compare", d); break;
      case "regex": if (d > 0) op("regex", d); break;
      case "call": {
        const lib = resolveLib(m, e.fn), name = e.fn.k === "attr" ? e.fn.name : lib, t = findTarget(m, f, e.fn, mods);
        if (t) { r.calls.push({ id: t, depth: d }); if (t === id) r.selfCalls++; }
        else if (handles.has(dotted(e.fn).split(".")[0])) { op("io", d + 1); if (d > 0) add("io", line, `I/O in a loop (\`${lib}\`)`, "Each iteration waits. Batch the calls; Rust would wait just as long.", 6); }
        else if (lib) {
          const top = m.imports.some((i) => i.as === dotted(e.fn).split(".")[0]) || /^(open|fetch|JSON)\b/.test(lib) ? lib : "";
          if (top) r.libs.add(top.split(".")[0].startsWith("@") ? top : top.split(/[./]/)[0]);
          if (GPU.test(top)) { op("gpu", d + 1); add("gpu", line, `Calls \`${top}\``, "Already runs in native or GPU kernels; the interpreter only dispatches.", 0); }
          else if (NATIVE.test(top)) { op("native", d + 1); add("native", line, `Calls \`${top}\``, "Vectorised native code: the heavy work is already outside the interpreter.", 0); }
          else if (IO.test(top) || (py && lib === "open")) { op("io", d + 1); add("io", line, `Synchronous I/O (\`${lib}\`)`, "Time goes to waiting, which Rust does not shorten. Batch it, or move it off the hot path.", d > 0 ? 6 : 0); }
          else if (HASH.test(top)) { op("hash", d); if (d > 0) add("hash", line, `Hashing in a loop (\`${lib}\`)`, "Short inputs pay the call overhead of the native hash on each iteration.", 8); }
          else if (JSONL.test(top)) { op("json", d + 1); if (d > 0) add("json", line, `Serialisation in a loop (\`${lib}\`)`, "Each call builds a full tree of interpreter objects. `serde` streams into typed structs instead.", 10); }
          else if (RE_LIB.test(top)) { op("regex", d + 1); if (d > 0) add("regex", line, `Regex in a loop (\`${lib}\`)`, py ? "CPython's `re` is a backtracking interpreter; the Rust `regex` crate compiles to automata." : "Regex setup and match objects are rebuilt per iteration.", 9); }
        }
        if (/^[A-Z_]+$/.test(dotted(e.fn).split(".")[0]) && ["findall", "finditer", "sub", "match", "search", "split", "test"].includes(name)) { op("regex", d + 1); add("regex", line, "Regex scan", "Every match becomes an interpreter object; Rust iterates over borrowed slices.", d > 0 ? 9 : 6); }
        if (STR_M.has(name)) { op("string", d); }
        if (ROWS.has(name)) { deepen(d + 1, line); add("rows", line, `Row-wise pandas \`.${name}()\``, "Boxes every row into a Series. Vectorise it, or port the loop.", 24); }
        if (["sorted", "sort"].includes(name) && d > 0) add("sort", line, "Sorting inside a loop", "O(n log n) work repeated on every iteration.", 8);
        if ((name === "pop" && e.args[0]?.k === "num" && e.args[0].v === "0") || name === "shift") { if (d > 0) add("shift", line, "Removing from the front of an array in a loop", "Each call moves all remaining elements. Use a deque.", 10); }
        if (["append", "push", "get", "set", "add", "setdefault", "has"].includes(name)) op("collections", d);
        if (["map", "filter", "forEach", "flatMap", "find", "some", "every", "sum", "any", "all", "max", "min"].includes(name) && e.args.length) deepen(d + (e.args[0].k === "comp" ? 0 : name === "max" || name === "min" ? (e.args.length > 1 ? 0 : 1) : 1), line);
        break;
      }
    }
    const kids: any[] = [];
    for (const v of Object.values(e)) Array.isArray(v) ? kids.push(...v) : v && typeof v === "object" && kids.push(v);
    for (const k of kids) if (k?.k) expr(k, d); else if (k?.e?.k) expr(k.e, d); else if (k && typeof k === "object" && e.k === "call" && k === e.kw) Object.values(e.kw).forEach((x) => expr(x, d));
  };
  const stmts = (b: Stmt[], d: number): void => b.forEach((s) => {
    const line = s.line ?? f.line;
    switch (s.k) {
      case "for": case "while": {
        if (s.k === "for") { expr(s.iter, d); if (s.iter.k === "name" && strs.has(s.iter.id)) { op("string", d + 1); add("chars", line, "Iterates over characters", py ? "Each character becomes a `str` object." : "Each character becomes a string.", 10); } }
        deepen(d + 1, line);
        if (s.k === "while") expr(s.test, d + 1);
        stmts(s.body, d + 1);
        return;
      }
      case "if": expr(s.test, d); stmts(s.body, d); stmts(s.orelse, d); return;
      case "assign": expr(s.value, d); if (s.target.k !== "name") { expr(s.target, d); if (s.target.k === "index") op("collections", d); } return;
      case "aug":
        expr(s.value, d); if (s.target.k !== "name") expr(s.target, d);
        if (s.op === "+" && d > 0 && s.target.k === "name" && strs.has(s.target.id)) { op("string", d); add("string-build", line, "Builds a string piece by piece in a loop", "Immutable strings are reallocated as they grow; Rust's `String` grows in place.", 9); }
        else op("numeric", d);
        if (s.target.k === "index" && d > 0) add("dict", line, "Per-item table updates", py ? "Every update hashes the key, boxes the value and goes through the interpreter." : "Every update hashes the key and may change the object's hidden class.", 7);
        return;
      case "return": expr(s.e, d); return;
      case "expr": expr(s.e, d); return;
      case "raise": return;
      case "with": expr(s.e, d); stmts(s.body, d); return;
      case "other": s.kids.forEach((k) => expr(k, d)); s.bodies.forEach((x) => stmts(x, d)); return;
    }
  });
  stmts(f.body, 0);
  return r;
}

function report(r: Raw, eff: number, hot: boolean): FnReport {
  const { f, m } = r, py = m.lang === "python", o = r.ops, g = (k: string) => o[k] ?? 0;
  const own = r.depth, base = [0, 24, 50, 70, 80][Math.min(own, 4)];
  const findings = [...r.findings];
  const interp = py ? "the interpreter dispatches bytecode and boxes every number" : "the JIT still bounds-checks, guards types and allocates";
  if (own >= 2) findings.unshift({ kind: "nested-loop", line: r.loopLine, title: `${own} nested loops`, why: `The innermost statement runs O(n${own === 2 ? "²" : own === 3 ? "³" : "⁴"}) times, and ${interp}.`, points: base });
  else if (own === 1) findings.unshift({ kind: "loop", line: r.loopLine, title: "Loop over the input", why: `Each step costs far more than the work it does, because ${interp}.`, points: base });
  if (eff > own) findings.push({ kind: "nested-loop", line: f.line, title: `Calls looping functions from ${own ? "a loop" : "its body"}`, why: `Together with its callees the work nests ${eff} loops deep.`, points: Math.min(18, (eff - own) * 8) });
  if (r.selfCalls > 1) findings.unshift({ kind: "recursion", line: f.line, title: "Branching recursion", why: `Calls itself ${r.selfCalls} times per step; ${py ? "every Python call builds a frame object" : "call overhead dominates"}.`, points: 52 });
  else if (r.selfCalls === 1) findings.push({ kind: "recursion", line: f.line, title: "Recursion", why: py ? "Every Python call builds a frame object." : "Call overhead per step.", points: 14 });
  if (own > 0 && g("numeric") + g("index") > 12) findings.push({ kind: "numeric", line: r.loopLine, title: "Scalar arithmetic in the inner loop", why: py ? "Every intermediate result is a heap-allocated object. In Rust it is one register." : "Numbers are doubles with type guards; Rust keeps them in registers and can vectorise.", points: 10 });
  else if (own > 0 && g("string")) findings.push({ kind: "chars", line: r.loopLine, title: "String work in the loop", why: py ? "Every strip, split or replace allocates a new `str`. Rust borrows slices of the input." : "Every call allocates a new string. Rust borrows slices of the input.", points: 8 });
  if (hot) findings.push({ kind: "loop", line: f.line, title: "Called from a loop elsewhere", why: "Its cost is multiplied by the caller's iteration count.", points: 8 });

  const scores: [Profile, number][] = [["numeric", g("numeric") + g("index") * 0.7], ["string", g("string") * 2.5], ["regex", g("regex") * 3], ["collections", g("collections") * 1.5 + g("json") * 3 + g("alloc")]];
  const [top, topV] = scores.sort((a, b) => b[1] - a[1])[0];
  const outside = g("gpu") + g("native");
  let profile: Profile = topV > 0 ? top : "glue";
  let score = findings.reduce((a, x) => a + x.points, 0) * (py ? 1 : 0.85);
  if (outside && outside * 4 >= topV) { profile = "native"; score = Math.min(score * 0.25, 18); }
  else if (g("io") && g("io") * 2 >= topV) { profile = "io"; score = Math.min(score * 0.4, 24); }
  else if (own === 0 && r.selfCalls === 0) score = Math.min(score, 30);
  const loc = f.endLine - f.line + 1;
  return {
    id: r.id, file: m.file, name: f.name, cls: f.cls, lang: m.lang, line: f.line, endLine: f.endLine, loc,
    score: Math.round(Math.min(100, score)), loopDepth: own, effectiveDepth: eff,
    complexity: r.selfCalls > 1 ? "O(2ⁿ) worst case" : ["O(1)", "O(n)", "O(n²)", "O(n³)", "O(n⁴+)"][Math.min(own, 4)], profile,
    findings: findings.sort((a, b) => b.points - a.points), calls: [...new Set(r.calls.map((c) => c.id))], libs: [...r.libs], calledInLoop: hot,
  };
}
