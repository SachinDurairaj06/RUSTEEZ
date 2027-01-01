// Typed IR -> Rust. Infers types to a fixpoint, then generates code; anything it cannot port faithfully throws Unsupported.
import { dotted, walk, type Expr, type Func, type Module, type RecordDef, type Stmt, type Type } from "./ir.ts";
import { after, blockEvent, diverges, event, parents, reads, stringBuilders, targetNames, type Mutates, type Parent } from "./flow.ts";
import { BOOL, CHAR, FLOAT, INT, NONE, STR, UNK, Unsupported, bare, ident, isCharLit, isCopy, isShared, join, known, list, opt, paren, rustChar, rustStr, same, show, snake, strip } from "./types.ts";

export interface Blocker { reason: string; line?: number }
export interface PortedFn { id: string; file: string; name: string; rustName: string; mod: string; params: { name: string; type: Type }[]; ret: Type; mutates: string[]; line: number; endLine: number }
export interface Transpiled {
  ported: PortedFn[];
  failed: Map<string, Blocker>;
  /** Rust module name -> source of `src/<name>.rs`. */
  modules: Map<string, string>;
  records: RecordDef[];
  usesRegex: boolean;
  notes: string[];
}
/** Emitted as a Rust `const`. Anything else becomes a `LazyLock`, which has to be dereferenced. */
const isConst = (e: Expr): boolean => e.k === "num" || e.k === "bool" || (e.k === "un" && e.op === "-" && isConst(e.e)) || (e.k === "bin" && ["+", "-", "*"].includes(e.op) && isConst(e.l) && isConst(e.r));

const assigns = (b: Stmt[], n: string): boolean => { let hit = false; walk(b, (x) => { if ((x.k === "assign" || x.k === "aug" || x.k === "for") && targetNames(x.target).includes(n)) hit = true; }); return hit; };
const testedForNone = (b: Stmt[], n: string): boolean => { let hit = false; walk(b, (x) => { if (x.k === "cmp" && (x.op === "is" || x.op === "isnot") && x.r.k === "none" && x.l.k === "name" && x.l.id === n) hit = true; }); return hit; };
/** An index that reads the length of the vector it is about to change has to be computed first. */
function hoist(at: string): { pre: string[]; at: string } {
  const pre: string[] = [];
  for (let i = 0; i < at.length; i++) {
    if (at[i] !== "[") continue;
    let depth = 1, j = i + 1;
    for (; depth; j++) depth += +(at[j] === "[") - +(at[j] === "]");
    const index = at.slice(i + 1, j - 1);
    if (!index.includes("len()")) { i = j - 1; continue; }
    const name = `at${pre.length || ""}__`;
    pre.push(`let ${name} = ${index};`);
    at = at.slice(0, i) + at.slice(i).replaceAll(`[${index}]`, `[${name}]`);
    i += name.length + 1;
  }
  return { pre, at };
}

export const fnId = (file: string, f: Func): string => `${file}::${f.cls ? `${f.cls}.` : ""}${f.name}`;
export const MAIN = "__main__";

type Kind = "own" | "ref" | "slice" | "mutref";
/** How an iterator yields its items. */
type Shape = { m: "val" | "ref"; t: Type } | { m: "usize" } | { m: "tup"; es: Shape[] };
interface Info { ty: Type; gen: (want: Type) => string; place?: boolean; flex?: boolean; /** borrowed &str form */ str?: () => string; /** Option<&T> form of an optional lookup */ peek?: () => string }
interface F { id: string; mod: Module; fn: Func; env: Map<string, Type>; ret: Type; mutParams: Set<string>; annotated: Set<string>; /** names bound to open text files */ files: Set<string> }
interface Iter { code: string; shape: Shape; root?: string }

const PY_MUT = new Set(["append", "appendleft", "popleft", "extend", "pop", "insert", "remove", "sort", "reverse", "clear", "update", "setdefault", "add", "discard"]);
const JS_MUT = new Set(["push", "pop", "shift", "unshift", "splice", "set", "delete", "add", "clear", "sort", "reverse", "fill"]);
const MATH1: Record<string, string> = { sqrt: "sqrt", exp: "exp", sin: "sin", cos: "cos", tan: "tan", tanh: "tanh", sinh: "sinh", cosh: "cosh", asin: "asin", acos: "acos", atan: "atan", log2: "log2", log10: "log10", log1p: "ln_1p", expm1: "exp_m1", fabs: "abs", cbrt: "cbrt" };
const zero = (e: Expr): boolean => (e.k === "num" && Number(e.v) === 0) || (e.k === "str" && e.v === "") || ((e.k === "list" || e.k === "set") && !e.els.length) || (e.k === "dict" && !e.keys.length);
const lit = (v: number): Expr => ({ k: "num", v: String(v), float: false });
const eqExpr = (a: Expr, b: Expr): boolean => JSON.stringify(a, (k, v) => k === "line" ? undefined : v) === JSON.stringify(b, (k, v) => k === "line" ? undefined : v);
const root = (e: Expr): string => { let x: Expr = e; while (x.k === "index" || x.k === "attr" || x.k === "slice") x = x.e; return x.k === "name" ? x.id : ""; };

export function transpile(mods: Module[], opts: { roots?: string[]; standalone?: boolean } = {}): Transpiled {
  return new Transpiler(mods, !!opts.standalone).run(opts.roots);
}

class Transpiler {
  mods: Module[];
  standalone: boolean;
  fns = new Map<string, F>();
  failed = new Map<string, Blocker>();
  consts = new Map<string, Type>();
  records = new Map<string, { fields: { name: string; type: Type }[]; lang: string }>();
  changed = false;
  final = false;
  tolerant = false;
  notes = new Set<string>();
  usesRegex = false;

  // per-function codegen state
  f!: F;
  kinds = new Map<string, Kind>();
  chars = new Set<string>();
  needMut = new Set<string>();
  nn = new Set<string>();
  /** Loop counters with a known literal start that only count up. */
  low = new Map<string, number>();
  mutated = new Set<string>();
  ps = new Map<Stmt, Parent>();
  decls = new Map<Stmt, Map<string, "let" | "defer" | "default">>();
  letAt = new Map<string, Stmt>();
  cur: Stmt | null = null;
  closure = 0;
  labels = 0;
  statics = new Map<string, Map<string, string>>();
  blockRets = new Map<Expr, Type>();
  retStack: Type[] = [];

  constructor(mods: Module[], standalone: boolean) {
    this.mods = mods.filter((m) => !m.error);
    this.standalone = standalone;
    for (const m of this.mods) for (const r of m.records) this.records.set(r.name, { lang: m.lang, fields: r.fields.map((f) => ({ name: f.name, type: f.ann ?? UNK })) });
  }
  get py(): boolean { return this.f.mod.lang === "python"; }
  no(reason: string, line?: number): never { throw new Unsupported(reason, line ?? this.cur?.line); }

  // ---------------------------------------------------------------- driver
  run(roots?: string[]): Transpiled {
    const cands = new Map<string, F>();
    const add = (mod: Module, src: Func) => {
      const fn = mod.lang === "python" ? { ...src, body: stringBuilders(src.body, src.params.map((p) => p.name)) } : src;
      const id = fnId(mod.file, fn);
      const f: F = { id, mod, fn, env: new Map(), ret: UNK, mutParams: new Set(), annotated: new Set(), files: new Set() };
      if (fn.cls) this.failed.set(id, { reason: "method of a class with shared state", line: fn.line });
      else if (fn.async) this.failed.set(id, { reason: "async function", line: fn.line });
      else if (fn.bad) this.failed.set(id, { reason: fn.bad, line: fn.line });
      else if (fn.decorators.length) this.failed.set(id, { reason: `decorated with @${fn.decorators[0]}`, line: fn.line });
      else cands.set(id, f);
    };
    for (const m of this.mods) {
      for (const fn of m.funcs) add(m, fn);
      for (const c of m.classes) for (const fn of c.methods) add(m, fn);
      if (this.standalone && m.main.length) add(m, { name: MAIN, cls: null, params: [], ret: NONE, body: m.main, line: m.main[0].line ?? 1, endLine: m.main.at(-1)!.line ?? 1, async: false, bad: null, decorators: [], reassignable: false, exported: true });
    }
    if (roots) {
      const seen = new Set<string>(), todo = roots.filter((r) => cands.has(r));
      while (todo.length) {
        const id = todo.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        this.fns = cands;
        this.f = cands.get(id)!;
        walk(this.f.fn.body, (n) => { if (n.k === "name" || n.k === "attr") { const t = this.findFn(n); if (t && cands.has(t)) todo.push(t); } });
      }
      for (const id of [...cands.keys()]) if (!seen.has(id)) cands.delete(id);
    }
    // Drop one failing function at a time: its callers then fail with a precise reason, everything else survives.
    for (;;) {
      this.fns = cands;
      const bad = this.attempt(cands);
      if (!bad) break;
      this.failed.set(bad.f.id, { reason: bad.err.message, line: bad.err.line ?? bad.f.fn.line });
      cands.delete(bad.f.id);
    }
    return this.emit(cands);
  }

  code = new Map<string, string>();
  attempt(cands: Map<string, F>): { f: F; err: Unsupported } | null {
    this.final = false;
    this.code.clear(); this.statics.clear(); this.consts.clear(); this.blockRets.clear(); this.notes.clear(); this.usesRegex = false;
    for (const [n, r] of this.records) {
      const decl = this.mods.flatMap((m) => m.records).find((x) => x.name === n);
      if (!decl) this.records.delete(n); else r.fields.forEach((f, i) => { f.type = decl.fields[i].ann ?? UNK; });
    }
    for (const f of cands.values()) {
      f.env.clear(); f.mutParams.clear(); f.annotated.clear();
      f.ret = f.fn.ret ?? UNK;
      for (const p of f.fn.params) { f.env.set(p.name, p.ann ?? UNK); if (p.ann && known(p.ann)) f.annotated.add(p.name); }
    }
    const guard = (f: F, g: () => void) => {
      try { g(); return null; } catch (err) {
        // one odd function must not stop a scan of thousands: refuse it, and say that this is our bug
        return { f, err: err instanceof Unsupported ? err : new Unsupported(`internal error in RUSTEEZ (${String((err as Error)?.message)}), please report it`, f.fn.line) };
      }
    };
    for (let pass = 0; pass < 15; pass++) {
      this.changed = false;
      for (const f of cands.values()) {
        const bad = guard(f, () => { this.enter(f); f.fn.params.forEach((p) => { if (p.def && p.def.k !== "none") this.grow(p.name, this.info(p.def).ty); else if (p.def) this.grow(p.name, NONE); }); this.inferBlock(f.fn.body); if (!diverges(f.fn.body)) this.growRet(NONE); });
        if (bad) return bad;
      }
      this.evidence(cands, pass);
      if (!this.changed) break;
    }
    for (const f of cands.values()) {
      const bad = guard(f, () => {
        this.enter(f);
        for (const [n, t] of f.env) {
          const isParam = f.fn.params.some((p) => p.name === n);
          const o = this.opaque(t);
          if (o) this.no(`${o} values have no direct Rust equivalent (\`${n}\`)`, f.fn.line);
          if (!known(t)) this.no(isParam ? `cannot infer the type of parameter \`${n}\` (${show(t)}); add a type annotation` : `cannot infer the element type of \`${n}\` (${show(t)})`, f.fn.line);
        }
        if (!known(f.ret)) this.no(`cannot infer the return type (${show(f.ret)})`, f.fn.line);
        const o = this.opaque(f.ret);
        if (o) this.no(`returns ${o}, which has no direct Rust equivalent`, f.fn.line);
      });
      if (bad) return bad;
    }
    this.final = true;
    for (let more = true; more;) {
      more = false;
      for (const f of cands.values()) {
        this.enter(f);
        const ps = f.fn.params.filter((p) => !f.mutParams.has(p.name) && !isCopy(f.env.get(p.name)!) && blockEvent(f.fn.body, p.name, this.mutates) === "mut");
        for (const p of ps) { f.mutParams.add(p.name); more = true; }
      }
    }
    for (const f of cands.values()) {
      const bad = guard(f, () => { this.enter(f); this.code.set(f.id, this.genFn(f).replace(/\(\*((?:\w+::)*[A-Z_][A-Z0-9_]*)\)(?=\[|\.(?!clone\(\)))/g, "$1")); });
      if (bad) return bad;
    }
    return null;
  }

  opaque(t: Type): string | null {
    switch (t.t) {
      case "other": return t.name;
      case "rec": { const r = this.records.get(t.name); return r ? r.fields.map((f) => f.type.t === "unk" ? `\`${t.name}.${f.name}\` of unknown type` : this.opaque(f.type)).find(Boolean) ?? null : t.name; }
      case "list": case "set": case "opt": return this.opaque(t.e);
      case "dict": return this.opaque(t.k) ?? this.opaque(t.v);
      case "tuple": return t.es.map((x) => this.opaque(x)).find(Boolean) ?? null;
    }
    return null;
  }

  enter(f: F): void { this.f = f; this.cur = null; this.closure = 0; this.retStack = []; }

  /** Learn types of unannotated parameters from calls in code that is not itself being ported. */
  evidence(cands: Map<string, F>, pass: number): void {
    if (![...cands.values()].some((f) => f.fn.params.some((p) => !f.annotated.has(p.name)))) return;
    const ghosts: { mod: Module; body: Stmt[]; fn?: Func }[] = [];
    for (const m of this.mods) {
      ghosts.push({ mod: m, body: [...m.consts, ...m.top, ...m.main] });
      for (const fn of [...m.funcs, ...m.classes.flatMap((c) => c.methods)]) if (!cands.has(fnId(m.file, fn))) ghosts.push({ mod: m, body: fn.body, fn });
    }
    if (pass > 6) return;
    this.tolerant = true;
    for (const g of ghosts) {
      const env = new Map<string, Type>();
      g.fn?.params.forEach((p) => env.set(p.name, p.ann ?? UNK));
      this.enter({ id: "", mod: g.mod, fn: g.fn ?? ({ params: [], body: g.body } as any), env, ret: UNK, mutParams: new Set(), annotated: new Set(), files: new Set() });
      const before = this.changed;
      for (let i = 0; i < 2; i++) this.inferBlock(g.body);
      this.changed = before || this.evidenceChanged;
      this.evidenceChanged = false;
    }
    this.tolerant = false;
  }
  evidenceChanged = false;

  // ---------------------------------------------------------------- name resolution
  findMod(from: Module, name: string): Module | undefined {
    const rel = from.lang === "python" ? name.replace(/^\.+/, "").replace(/\./g, "/") : name.replace(/^(\.\.?\/)+/, "").replace(/\.\w+$/, "");
    if (!rel || (from.lang === "js" && !name.startsWith("."))) return undefined;
    const hits = this.mods.filter((m) => { const p = m.file.replace(/\.\w+$/, ""); return m.lang === from.lang && (p === rel || p.endsWith(`/${rel}`)); });
    return hits.length > 1 ? hits.find((m) => m.file.split("/").slice(0, -1).join("/") === from.file.split("/").slice(0, -1).join("/")) ?? hits[0] : hits[0];
  }
  /** Where a global name is defined: [module, name]. */
  global(id: string): [Module, string] | null {
    const m = this.f.mod;
    if (m.funcs.some((f) => f.name === id) || m.consts.some((c) => c.target.k === "name" && c.target.id === id)) return [m, id];
    const imp = m.imports.find((i) => i.as === id && i.name);
    const t = imp && this.findMod(m, imp.module);
    return t ? [t, imp!.name!] : null;
  }
  findFn(e: Expr): string | null {
    if (e.k === "name") {
      if (this.f.env.has(e.id)) return null;
      const g = this.global(e.id);
      return g && g[0].funcs.some((f) => f.name === g[1]) ? `${g[0].file}::${g[1]}` : null;
    }
    if (e.k === "attr" && e.e.k === "name") {
      const base = e.e.id, imp = this.f.mod.imports.find((i) => i.as === base && !i.name);
      const t = imp && this.findMod(this.f.mod, imp.module);
      return t?.funcs.some((f) => f.name === e.name) ? `${t.file}::${e.name}` : null;
    }
    return null;
  }
  /** `import numpy as np; np.x` -> "numpy.x"; `from math import sqrt` -> "math.sqrt". */
  lib(e: Expr): string {
    const d = dotted(e);
    if (!d) return "";
    if (d[0] === "#") return d.slice(1);
    const [head, ...rest] = d.split(".");
    if (this.f.env.has(head)) return "";
    const imp = this.f.mod.imports.find((i) => i.as === head);
    if (!imp) return d;
    return [imp.module.replace(/^node:/, ""), ...(imp.name ? [imp.name] : []), ...rest].join(".");
  }

  // ---------------------------------------------------------------- inference
  grow(name: string, t: Type): void {
    if (this.final || t.t === "unk") return;
    const old = this.f.env.get(name) ?? UNK;
    if (this.f.annotated.has(name)) return;
    const next = join(old, t, this.cur?.line);
    if (!same(old, next)) { this.f.env.set(name, next); this.changed = true; }
    else if (!this.f.env.has(name)) this.f.env.set(name, next);
  }
  growRet(t: Type): void {
    if (this.final) return;
    if (this.retStack.length) { this.retStack[this.retStack.length - 1] = join(this.retStack.at(-1)!, t, this.cur?.line); return; }
    if (this.f.fn.ret && known(this.f.fn.ret)) return;
    const next = join(this.f.ret, t, this.cur?.line);
    if (!same(next, this.f.ret)) { this.f.ret = next; this.changed = true; }
  }
  /** Push type knowledge into the place an expression denotes. */
  into(e: Expr, t: Type): void {
    if (this.final || t.t === "unk") return;
    if (e.k === "name") {
      if (this.f.env.has(e.id)) this.grow(e.id, t);
      return;
    }
    if (e.k === "slice") { this.into(e.e, t); return; }
    if (e.k === "call" && e.fn.k === "attr" && e.fn.name === "setdefault" && e.args.length === 2) { this.into(e.fn.e, { t: "dict", k: this.ty(e.args[0]), v: t }); return; }
    if (e.k === "index") {
      const b = strip(this.ty(e.e));
      if (b.t === "dict") this.into(e.e, { ...b, k: join(b.k, this.ty(e.i)), v: join(b.v, t) });
      else if (b.t === "list") this.into(e.e, { ...b, e: join(b.e, t, e.line) });
      else if (b.t === "unk" && ["int", "float"].includes(this.ty(e.i).t)) this.into(e.e, list(t));
      return;
    }
    if (e.k === "attr") {
      const b = strip(this.ty(e.e));
      const fld = b.t === "rec" && this.records.get(b.name)?.fields.find((x) => x.name === e.name);
      if (fld && !known(fld.type)) { fld.type = join(fld.type, t, e.line); this.changed = true; }
    }
  }
  inferBlock(b: Stmt[]): void {
    for (const s of b) {
      if (!this.tolerant) { this.infer(s); continue; }
      // this code is only read for type hints, so whatever goes wrong here costs one hint and not the scan
      try { this.infer(s); } catch { /* no hint */ }
    }
  }
  bindType(target: Expr, t: Type): void {
    if (target.k === "name") { if (!this.f.env.has(target.id)) this.f.env.set(target.id, UNK); this.grow(target.id, t); return; }
    if (target.k === "tuple") {
      const s = strip(t);
      if (s.t === "tuple" && (s.es.length === target.els.length || (!this.py && s.es.length > target.els.length))) target.els.forEach((x, i) => this.bindType(x, s.es[i]));
      else if (s.t === "list") target.els.forEach((x) => this.bindType(x, s.e));
      else if (s.t === "unk") target.els.forEach((x) => this.bindType(x, UNK));
      else this.no(`cannot unpack ${show(t)} into ${target.els.length} names`);
      return;
    }
    if (target.k === "other") this.no(target.what);
    this.into(target, t);
  }
  infer(s: Stmt): void {
    this.cur = s;
    switch (s.k) {
      case "assign": {
        if (s.ann && s.target.k === "name" && known(s.ann) && !this.final) {
          const old = this.f.env.get(s.target.id);
          if (!old || !same(old, s.ann)) { this.f.env.set(s.target.id, s.ann); this.changed = true; }
          this.f.annotated.add(s.target.id);
        }
        if (s.value.k === "other" && s.value.what === "default") return;
        this.bindType(s.target, this.ty(s.value));
        // `const [k, v] = line.split("=")` and then `v !== undefined`: v may be missing
        if (!this.py && s.target.k === "tuple") for (const x of s.target.els) if (x.k === "name" && testedForNone(this.f.fn.body, x.id)) this.grow(x.id, { t: "opt", e: UNK });
        return;
      }
      case "aug": this.bindType(s.target, this.ty({ k: "bin", op: s.op, l: s.target, r: s.value, line: s.line })); return;
      case "expr": this.ty(s.e); return;
      case "return": this.growRet(s.e ? this.ty(s.e) : NONE); return;
      case "if": this.ty(s.test); this.inferBlock(s.body); this.inferBlock(s.orelse); return;
      case "while": this.ty(s.test); this.inferBlock(s.body); return;
      case "for": this.bindShape(s.target, this.iter(s.iter).shape); this.inferBlock(s.body); return;
      case "with": {
        if (s.e.k !== "call" || this.lib(s.e.fn) !== "open") this.no("with block");
        this.openPath(s.e); this.f.files.add(s.as); this.bindType({ k: "name", id: s.as }, STR); this.inferBlock(s.body); return;
      }
      case "raise": if (s.msg) this.ty(s.msg); return;
      case "other":
        if (this.tolerant) { s.bodies.forEach((b) => this.inferBlock(b)); return; }
        this.no(s.what, s.line);
    }
  }
  shapeType(s: Shape): Type { return s.m === "usize" ? INT : s.m === "tup" ? { t: "tuple", es: s.es.map((x) => this.shapeType(x)) } : s.t; }
  bindShape(t: Expr, s: Shape): void { this.bindType(t, this.shapeType(s)); }
  ty(e: Expr): Type { return this.info(e).ty; }

  recordFor(e: Extract<Expr, { k: "record" }>): string {
    const names = e.fields.map((f) => f.name);
    for (const [n, r] of this.records) {
      if (names.every((x) => r.fields.some((f) => f.name === x)) && r.fields.every((f) => names.includes(f.name) || f.type.t === "opt")) {
        for (const f of e.fields) {
          const fld = r.fields.find((x) => x.name === f.name)!, t = this.ty(f.e);
          if (!this.final && !known(fld.type)) { const j = join(fld.type, t, e.line); if (!same(j, fld.type)) { fld.type = j; this.changed = true; } }
          else if (!this.final && !this.declared(n)) { const j = join(fld.type, t, e.line); if (!same(j, fld.type)) { fld.type = j; this.changed = true; } }
        }
        return n;
      }
    }
    let n = "Rec" + names.slice(0, 3).map((x) => x[0].toUpperCase() + x.slice(1)).join("");
    while (this.records.has(n)) n += "X";
    this.records.set(n, { lang: this.f.mod.lang, fields: e.fields.map((f) => ({ name: f.name, type: this.ty(f.e) })) });
    this.changed = true;
    return n;
  }

  declared(n: string): boolean { return this.mods.some((m) => m.records.some((r) => r.name === n)); }

  // ---------------------------------------------------------------- expression core
  raw(e: Expr): string { const i = this.info(e); return i.gen(i.ty); }

  /** Owned value of type `want`. */
  own(e: Expr, want?: Type): string {
    const i = this.info(e), w = want ?? i.ty;
    if (i.ty.t === "none" && w.t !== "none") return w.t === "opt" ? "None" : this.no(`None used where ${show(w)} is needed`, e.line);
    if (w.t === "opt" && i.ty.t !== "opt" && !(e.k === "cond" || (e.k === "logic" && e.op !== "??" && this.ty(e.l).t !== "opt"))) return `Some(${this.own(e, w.e)})`;
    if (!i.place) {
      if (i.peek && w.t !== "opt") return this.coerce(`${i.peek()}.unwrap().clone()`, strip(i.ty), w);
      if (i.flex || (w.t === "char" && isCharLit(e))) return i.gen(w);
      if (i.str) return this.coerce(`${paren(i.str())}.to_string()`, STR, w);
      return this.coerce(i.gen(i.ty), i.ty, w);
    }
    const code = i.gen(i.ty);
    if (isCopy(i.ty)) return this.coerce(code, i.ty, w);
    this.aliasCheck(e, i.ty);
    if (e.k === "name" && this.kinds.get(e.id) === "own" && !this.closure && this.cur && this.count(this.cur, e.id) === 1) {
      const loops = this.cur.k === "for" || this.cur.k === "while";
      const ev = loops ? "read" : after(this.ps, this.cur, e.id);
      const local = this.letAt.has(e.id);
      if (!ev && !this.inExprLoop && local) return this.coerce(code, i.ty, w);
      if (ev === "rebind" && !this.inExprLoop && local) return this.coerce(code, i.ty, w);
    }
    if (i.ty.t === "opt" && w.t !== "opt") return this.coerce(`${code}.as_ref().unwrap().clone()`, i.ty.e, w);
    const k = e.k === "name" ? this.kinds.get(e.id) : "own";
    const clone = k === "slice" ? (i.ty.t === "str" ? "to_string" : "to_vec") : i.ty.t === "str" && k === "ref" ? "to_string" : "clone";
    return this.coerce(`${code}.${clone}()`, i.ty, w);
  }
  inExprLoop = 0;
  count(s: Stmt, x: string): number { let n = 0; walk(s, (e) => { if (e.k === "name" && e.id === x) n++; }); return n; }

  /** Storing a container shares it in Python/JS but copies it in Rust: refuse when a later in-place change could tell. */
  aliasCheck(e: Expr, t: Type): void {
    const r = root(e);
    if (!isShared(t) || !r || !this.mutated.has(r) || !this.cur || this.cur.k === "return") return;
    if (after(this.ps, this.cur, r, this.mutates) === "mut") this.no(`\`${r}\` is stored and then changed in place, so both names must see the change`, e.line);
  }

  coerce(code: string, from: Type, to: Type): string {
    if (same(from, to) || to.t === "unk") return code;
    if (to.t === "opt") return from.t === "opt" ? (same(from.e, to.e) ? code : `${paren(code)}.map(|v| ${this.coerce("v", from.e, to.e)})`) : from.t === "none" ? "None" : `Some(${this.coerce(code, from, to.e)})`;
    if (from.t === "opt") return this.coerce(`${paren(code)}.unwrap()`, from.e, to);
    if (from.t === "int" && to.t === "float") return /^-?\d+$/.test(code) ? `${code}.0` : `${paren(code)} as f64`;
    if (from.t === "char" && to.t === "str") return `${paren(code)}.to_string()`;
    if (from.t === "float" && to.t === "int" && !this.py) return `${paren(code)} as i64`;
    if (from.t === "list" && to.t === "list") return `${paren(code)}.into_iter().map(|v| ${this.coerce("v", from.e, to.e)}).collect::<Vec<_>>()`;
    if (from.t === "set" && to.t === "set") return `${paren(code)}.into_iter().map(|v| ${this.coerce("v", from.e, to.e)}).collect::<Set<_>>()`;
    if (from.t === "dict" && to.t === "dict") return same(from.k, to.k) && same(from.v, to.v) ? code : `${paren(code)}.into_iter().map(|(k, v)| (${this.coerce("k", from.k, to.k)}, ${this.coerce("v", from.v, to.v)})).collect::<Dict<_, _>>()`;
    if (from.t === "tuple" && to.t === "tuple" && from.es.length === to.es.length) return `{ let t = ${code}; (${from.es.map((x, i) => this.coerce(`t.${i}`, x, to.es[i])).join(", ")}) }`;
    this.no(`needs ${show(to)} but the value is ${show(from)}`);
  }

  /** Something methods can be called on. */
  place(e: Expr): string {
    const i = this.info(e), c = i.gen(i.ty);
    if (i.peek) return `${i.peek()}.unwrap()`;
    if (i.ty.t === "opt") return isCopy(i.ty) ? `${paren(c)}.unwrap()` : `${paren(c)}.as_ref().unwrap()`;
    return i.place ? c : paren(c);
  }
  ref(e: Expr): string {
    const i = this.info(e);
    if (i.ty.t === "opt") return paren(this.place(e));
    if (i.place && e.k === "name" && !isCopy(i.ty)) {
      const k = this.kinds.get(e.id);
      if (k === "ref" || k === "slice" || k === "mutref") return ident(e.id);
    }
    return `&${i.place ? i.gen(i.ty) : paren(i.flex ? i.gen(i.ty) : i.gen(i.ty))}`;
  }
  /** `&str` view of a string expression. */
  sref(e: Expr): string {
    if (e.k === "str") return rustStr(e.v);
    const i = this.info(e);
    if (strip(i.ty).t === "char") return `${paren(this.own(e, CHAR))}.to_string().as_str()`;
    if (strip(i.ty).t !== "str") this.no(`expected a string, found ${show(i.ty)}`, e.line);
    if (i.str) return i.str();
    if (i.peek) return `${i.peek()}.unwrap().as_str()`;
    if (i.ty.t === "opt") return `${paren(i.gen(i.ty))}.as_ref().unwrap().as_str()`;
    if (i.place) return e.k === "name" && (this.kinds.get(e.id) === "slice" || this.kinds.get(e.id) === undefined) ? i.gen(i.ty) : `${i.gen(i.ty)}.as_str()`;
    return `${paren(i.gen(i.ty))}.as_str()`;
  }
  /** Receiver for a `str` method. */
  srecv(e: Expr): string {
    if (e.k === "str") return rustStr(e.v);
    const i = this.info(e);
    if (strip(i.ty).t === "char") return `${paren(this.own(e, CHAR))}.to_string()`;
    return i.str ? paren(i.str()) : this.place(e);
  }
  int(e: Expr): string { return this.own(e, INT); }
  float(e: Expr): string { return this.own(e, FLOAT); }

  nonneg(e: Expr): boolean {
    switch (e.k) {
      case "num": return !e.v.startsWith("-");
      case "name": return this.nn.has(e.id);
      case "attr": return e.name === "length" || e.name === "size";
      case "bin":
        if (e.op === "%") return this.py ? e.r.k === "num" && this.nonneg(e.r) && !e.r.float : this.nonneg(e.l);
        if (e.op === "&") return this.nonneg(e.l) || this.nonneg(e.r);
        if (e.op === ">>>") return true;
        if (e.op === "-") return e.l.k === "name" && e.r.k === "num" && (this.low.get(e.l.id) ?? 0) >= Number(e.r.v) && this.low.has(e.l.id);
        return ["+", "*", "//", ">>", "<<", "|", "^"].includes(e.op) && (this.py || !["|", "^", "<<"].includes(e.op)) && this.nonneg(e.l) && this.nonneg(e.r);
      case "call": {
        const n = this.lib(e.fn);
        if (["len", "ord", "__ceil", "__floor"].includes(n)) return n === "len" || n === "ord" || this.nonneg(e.args[0]);
        if (n === "abs" || n === "Math.abs") return true;
        if (["min", "Math.min"].includes(n)) return e.args.length > 1 && e.args.every((a) => this.nonneg(a));
        if (["max", "Math.max"].includes(n)) return e.args.length > 1 && e.args.some((a) => this.nonneg(a));
        return e.fn.k === "attr" && e.fn.name === "charCodeAt";
      }
      case "cond": return this.nonneg(e.a) && this.nonneg(e.b);
    }
    return false;
  }
  /** usize index into something of length `len`. */
  idx(i: Expr, len: string): string {
    const t = strip(this.ty(i));
    if (t.t !== "int" && !(t.t === "float" && !this.py)) this.no(`index of type ${show(t)}`, i.line);
    if (i.k === "num") return i.v;
    if (i.k === "un" && i.op === "-" && i.e.k === "num" && this.py) return `${len} - ${i.e.v}`;
    const c = this.own(i, t);
    if (t.t === "float") return `rt::at(${c})`;
    if (!this.py || this.nonneg(i)) return `${paren(c)} as usize`;
    return `rt::idx(${c}, ${len})`;
  }
  /** Borrowed lookup key for a dict/set whose key type is `k`. */
  key(e: Expr, k: Type): string {
    if (k.t === "str") return this.sref(e);
    return `&${paren(this.own(e, k))}`;
  }
  hashable(t: Type): void {
    if (t.t === "float") this.no("float keys in a dict or set");
    if (t.t === "tuple") t.es.forEach((x) => this.hashable(x));
  }

  truthy(e: Expr): string {
    if (e.k === "logic" && e.op !== "??") {
      const wrap = (x: Expr) => { const c = this.truthy(x); return x.k === "logic" && x.op !== e.op ? `(${c})` : c; };
      return `${wrap(e.l)} ${e.op === "and" ? "&&" : "||"} ${wrap(e.r)}`;
    }
    if (e.k === "un" && e.op === "not") { const c = this.truthy(e.e), m = c.endsWith(".is_some()") && paren(c) === c ? [c, c.replace(/is_some\(\)$/, "is_none()")] : /^!([\w.:]+(\(.*\))?)$/.exec(c); return m && paren(m[1]) === m[1] ? m[1] : `!${paren(c)}`; }
    const t = this.ty(e);
    switch (t.t) {
      case "bool": return this.own(e);
      case "int": return `${paren(this.own(e))} != 0`;
      case "float": return this.py ? `${paren(this.own(e))} != 0.0` : `{ let v = ${this.own(e)}; v != 0.0 && !v.is_nan() }`;
      case "char": return "true";
      case "str": return `!${this.srecv(e)}.is_empty()`;
      case "list": case "dict": case "set": return this.py ? `!${this.place(e)}.is_empty()` : "true";
      case "none": return "false";
      case "rec": case "regex": case "match": return "true";
      case "opt": {
        const pk = this.info(e).peek;
        if (pk) return t.e.t === "str" || (this.py && ["list", "dict", "set"].includes(t.e.t)) ? `${pk()}.is_some_and(|v| !v.is_empty())` : `${pk()}.is_some()`;
        const c = paren(this.info(e).gen(t));
        if (t.e.t === "int") return `${c}.is_some_and(|v| v != 0)`;
        if (t.e.t === "float") return `${c}.is_some_and(|v| v != 0.0)`;
        if (t.e.t === "bool") return `${c} == Some(true)`;
        if (t.e.t === "str" || (this.py && ["list", "dict", "set"].includes(t.e.t))) return `${c}.as_ref().is_some_and(|v| !v.is_empty())`;
        return `${c}.is_some()`;
      }
    }
    this.no(`truth value of ${show(t)}`, e.line);
  }

  // ---------------------------------------------------------------- iteration
  private iterating = new Set<Expr>();
  iter(e: Expr): Iter {
    const val = (t: Type): Shape => ({ m: "val", t }), refS = (t: Type): Shape => ({ m: isCopy(t) ? "val" : "ref", t });
    const G = (f: () => string) => this.final ? f() : "";
    const gone = (t: Type) => isCopy(t) ? ".iter().copied()" : ".iter()";
    if (e.k === "call") {
      const n = this.findFn(e.fn) ? "" : this.lib(e.fn), a = e.args;
      if (n === "range" && a.length) {
        const ts = a.map((x) => this.ty(x).t);
        if (!this.py && ts.includes("float")) this.no("loop that starts at a non-integer value", e.line);
        if (!this.final) a.forEach((x) => this.hintInt(x));
        return { shape: val(INT), code: G(() => {
          const [lo, hi, st] = a.length === 1 ? [lit(0), a[0], null] : [a[0], a[1], a[2] ?? null];
          const L = paren(this.int(lo)), H = paren(this.int(hi));
          if (!st || (st.k === "num" && st.v === "1")) return `${L}..${H}`;
          if (st.k === "num") return `(${L}..${H}).step_by(${st.v})`;
          if (st.k === "un" && st.op === "-" && st.e.k === "num") {
            const inc = hi.k === "un" && hi.op === "-" && hi.e.k === "num" && hi.e.v === "1" ? "0" : paren(`${H} + 1`);
            return `(${inc}..=${L}).rev()${st.e.v === "1" ? "" : `.step_by(${st.e.v})`}`;
          }
          return `rt::range(${this.int(lo)}, ${this.int(hi)}, ${this.int(st)})`;
        }) };
      }
      if (n === "enumerate") {
        const it = this.iter(a[0]), start = a[1] ?? e.kw.start;
        if (start) return { ...it, shape: { m: "tup", es: [val(INT), it.shape] }, code: G(() => `(${this.int(start)}..).zip(${this.chain(it)})`) };
        return { ...it, shape: { m: "tup", es: [{ m: "usize" }, it.shape] }, code: G(() => `${this.chain(it)}.enumerate()`) };
      }
      if (n === "zip" && a.length >= 2) {
        const its = a.map((x) => this.iter(x));
        if (its.length === 2) return { shape: { m: "tup", es: its.map((i) => i.shape) }, code: G(() => `${this.chain(its[0])}.zip(${this.chain(its[1])})`) };
        if (its.length === 3) return { shape: { m: "tup", es: its.map((i) => i.shape) }, code: G(() => `${this.chain(its[0])}.zip(${this.chain(its[1])}).zip(${this.chain(its[2])}).map(|((a, b), c)| (a, b, c))`) };
        this.no("zip() of more than 3 iterables", e.line);
      }
      if (n === "reversed") { const it = this.iter(a[0]); return { ...it, code: G(() => `${this.chain(it)}.rev()`) }; }
      if (n.startsWith("Object.") && a.length === 1) {
        const d = strip(this.ty(a[0]));
        if (d.t === "dict") return this.dictIter(a[0], d, n.slice(7), G);
      }
      if (e.fn.k === "attr" && !a.length) {
        const b = strip(this.ty(e.fn.e)), m = e.fn.name, recv = e.fn.e;
        if (b.t === "dict" && ["items", "keys", "values", "entries"].includes(m)) return this.dictIter(recv, b, m, G);
        if (b.t === "str" && m === "split" && this.py) return { shape: { m: "val", t: { t: "str" } }, code: G(() => `${this.srecv(recv)}.split_whitespace()`), root: "&str" };
      }
      if (e.fn.k === "attr" && this.py && e.fn.name === "split" && a.length === 1 && a[0].k === "str" && a[0].v !== "" && strip(this.ty(e.fn.e)).t === "str") {
        const recv = e.fn.e;
        return { shape: val(STR), code: G(() => `${this.srecv(recv)}.split(${this.pat(a[0])})`), root: "&str" };
      }
      if ((n === "re.findall" || (e.fn.k === "attr" && e.fn.name === "findall")) && this.py) {
        const [rx, text] = n === "re.findall" ? [a[0], a[1]] : [(e.fn as any).e as Expr, a[0]];
        const r = this.regex(rx, n === "re.findall" ? a[2] ?? e.kw.flags : undefined);
        if (r.groups > 1) this.no("findall() with several groups", e.line);
        return { shape: val(STR), root: "&str", code: G(() => r.groups ? `${r.name()}.captures_iter(${this.sref(text)}).map(|c| c.get(1).map_or("", |g| g.as_str()))` : `${r.name()}.find_iter(${this.sref(text)}).map(|m| m.as_str())`) };
      }
    }
    if (e.k === "comp" && e.kind === "gen") { const c: Expr = { ...e, kind: "list" }; const t = this.ty(c); return { shape: val((t as any).e), code: G(() => `${paren(this.own(c))}.into_iter()`) }; }
    // info() of some calls asks for their iterator: coming back here means neither knows this form
    if (this.iterating.has(e)) this.no(`this form of ${dotted((e as any).fn) || "the call"}()`, e.line);
    this.iterating.add(e);
    let i: Info;
    try { i = this.info(e); } finally { this.iterating.delete(e); }
    const t = strip(i.ty);
    const r = i.place ? root(e) : undefined;
    switch (t.t) {
      case "unk": return { shape: val(UNK), code: "" };
      case "str":
        // a text file yields its lines, newline included
        if ((e.k === "name" && this.f.files.has(e.id)) || (e.k === "call" && this.lib(e.fn) === "open")) return { shape: val(STR), root: "&str", code: G(() => `${this.srecv(e)}.split_inclusive('\\n')`) };
        return { shape: val(CHAR), code: G(() => `${this.srecv(e)}.chars()`), root: r };
      case "list": case "set": return i.place
        ? { shape: refS(t.e), code: G(() => `${this.place(e)}${gone(t.e)}`), root: r }
        : { shape: val(t.e), code: G(() => `${paren(this.own(e, t))}.into_iter()`) };
      case "dict": return this.py ? this.dictIter(e, t, "keys", G) : this.dictIter(e, t, "entries", G);
    }
    this.no(`iteration over ${show(t)}`, e.line);
  }
  /** Like iter(), but a plain `.map()` stays lazy. Only for loops whose body changes nothing. */
  lazy(e: Expr): Iter {
    if (e.k !== "comp" || e.kind !== "list" || e.gens.length !== 1 || e.gens[0].ifs.length) return this.iter(e);
    const c = this.own(e);
    return { code: c.slice(0, c.lastIndexOf(".collect::<Vec<_>>()")), shape: { m: "val", t: this.ty(e.elt) } };
  }
  dictIter(recv: Expr, d: Extract<Type, { t: "dict" }>, m: string, G: (f: () => string) => string): Iter {
    const sh = (t: Type): Shape => ({ m: "ref", t }), r = this.info(recv).place ? root(recv) : undefined;
    if (m === "keys") return { shape: sh(d.k), root: r, code: G(() => `${this.place(recv)}.keys()`) };
    if (m === "values") return { shape: sh(d.v), root: r, code: G(() => `${this.place(recv)}.values()`) };
    return { shape: { m: "tup", es: [sh(d.k), sh(d.v)] }, root: r, code: G(() => `${this.place(recv)}.iter()`) };
  }
  chain(i: Iter): string { return /^[^(]*\.\./.test(i.code) ? `(${i.code})` : i.code; }
  hintInt(e: Expr): void { if (e.k === "name" && this.f.env.get(e.id)?.t === "unk") this.grow(e.id, INT); }

  /** Pattern plus prelude lines that bind `target` to an iterator item. */
  rebound = new Set<string>();
  bind(target: Expr, s: Shape, strs = false): { pat: string; pre: string[] } {
    const pre: string[] = [], mk = (n: string) => this.rebound.has(n) || this.mutated.has(n) ? this.mk(n) : ident(n);
    const go = (t: Expr, s: Shape): string => {
      if (t.k === "tuple") {
        // JavaScript may ignore the last elements; Python may not
        const els = (n: number): Expr[] => !this.py && n > t.els.length ? [...t.els, ...Array.from({ length: n - t.els.length }, (): Expr => ({ k: "name", id: "_" }))] : t.els.length === n ? t.els : this.no("unpacking a different number of values", t.line);
        if (s.m === "tup") return `(${els(s.es.length).map((x, i) => go(x, s.es[i])).join(", ")})`;
        if ((s.m === "val" || s.m === "ref") && strip(s.t).t === "tuple") { const es = (strip(s.t) as any).es as Type[]; return `(${els(es.length).map((x, i) => go(x, { m: s.m as "val", t: es[i] })).join(", ")})`; }
        return this.no("unpacking a list of unknown length", t.line);
      }
      if (t.k !== "name") return this.no("loop target that is not a plain name", t.line);
      const n = ident(t.id);
      if (t.id === "_") return "_";
      if (this.chars.has(t.id)) pre.push(this.shadow(t.id));
      if (s.m === "usize") { this.kinds.set(t.id, "own"); pre.unshift(`let ${mk(t.id)} = ${n} as i64;`); return n; }
      if (s.m === "tup") {
        this.kinds.set(t.id, "own");
        const parts = s.es.map((x, i) => x.m === "usize" ? `${n}.${i} as i64` : x.m === "ref" ? (isCopy(x.t) ? `*${n}.${i}` : `${n}.${i}.clone()`) : x.m === "val" ? `${n}.${i}` : this.no("nested pairs"));
        pre.unshift(`let ${mk(t.id)} = (${parts.join(", ")});`);
        return n;
      }
      if (this.rebound.has(t.id) && !isCopy(s.t) && (strs || s.m === "ref")) { this.kinds.set(t.id, "own"); pre.unshift(`let ${mk(t.id)} = ${n}.${strs || s.t.t === "str" ? "to_string" : "clone"}();`); return n; }
      if (strs && s.t.t === "str") { this.kinds.set(t.id, "slice"); return mk(t.id); }
      if (s.m === "val") { this.kinds.set(t.id, "own"); return mk(t.id); }
      if (isCopy(s.t)) { this.kinds.set(t.id, "own"); pre.unshift(`let ${mk(t.id)} = *${n};`); return n; }
      this.kinds.set(t.id, "ref");
      return n;
    };
    const pat = go(target, s);
    return { pat, pre };
  }
  /** `mut` is decided once the whole function is generated. */
  mk(name: string): string { return `\u0001${name}\u0002${ident(name)}`; }
  shadow(name: string): string {
    return this.py ? `let ${ident(name)}_ch: Vec<char> = ${ident(name)}.chars().collect();` : `let ${ident(name)}_ch: Vec<u16> = ${ident(name)}.encode_utf16().collect();`;
  }

  /** Nested loops for a comprehension around `inner`. */
  loops(gens: { target: Expr; iter: Expr; ifs: Expr[] }[], inner: () => string): string {
    this.inExprLoop++;
    try {
      const [g, ...rest] = gens, it = this.iter(g.iter), b = this.bind(g.target, it.shape, it.root === "&str");
      const conds = g.ifs.map((c) => this.truthy(c));
      const body = rest.length ? this.loops(rest, inner) : inner();
      return `for ${b.pat} in ${it.code} { ${b.pre.join(" ")} ${conds.length ? `if ${conds.map((c) => conds.length > 1 ? paren(c) : c).join(" && ")} { ${body} }` : body} }`;
    } finally { this.inExprLoop--; }
  }
  inferGens(e: Extract<Expr, { k: "comp" }>): void {
    for (const g of e.gens) { this.bindShape(g.target, this.iter(g.iter).shape); g.ifs.forEach((c) => this.ty(c)); }
  }

  // ---------------------------------------------------------------- regex
  regex(e: Expr, flagsArg?: Expr): { groups: number; name: (anchor?: "start" | "full") => string } {
    let src = "", flags = "";
    const flag = (x?: Expr) => { if (!x) return; if (x.k === "bin" && x.op === "|") { flag(x.l); flag(x.r); return; } const f = ({ IGNORECASE: "i", I: "i", MULTILINE: "m", M: "m", DOTALL: "s", S: "s" } as any)[dotted(x).split(".").at(-1)!]; if (!f) this.no("regex flag", x.line); flags += f; };
    if (e.k === "regex") { src = e.v; flags = e.flags; }
    else if (e.k === "str") { src = e.v; flag(flagsArg); }
    else if (e.k === "name") {
      const g = this.global(e.id), c = g && g[0].consts.find((c) => c.target.k === "name" && c.target.id === g[1]);
      if (!c) this.no("regex that is not a constant", e.line);
      return this.regex(c.value);
    } else if (e.k === "call" && this.lib(e.fn) === "re.compile") return this.regex(e.args[0], e.args[1] ?? e.kw.flags);
    else this.no("regex that is not a constant", e.line);
    if (/\(\?(=|!|<=|<!|P=|\()|\\[1-9]/.test(src)) this.no("regex with lookaround or back-references", e.line);
    const js = e.k === "regex";
    if (js) src = src.replace(/\\(.)/g, (m, c) => ({ d: "[0-9]", w: "[0-9A-Za-z_]", D: "[^0-9]", W: "[^0-9A-Za-z_]", b: "(?-u:\\b)", "/": "/" } as any)[c] ?? m).replace(/\(\?<(?![=!])/g, "(?P<");
    else if (/(^|[^\\])\$/.test(src) && !flags.includes("m")) this.notes.add("Python's `$` also matches before a trailing newline; Rust's does not.");
    const groups = (src.replace(/\\./g, "").replace(/\[[^\]]*\]/g, "").match(/\((?!\?)|\(\?P</g) ?? []).length;
    const pre = flags.replace(/[^ims]/g, "");
    return { groups, name: (anchor) => {
      this.usesRegex = true;
      let p = (pre ? `(?${pre})` : "") + src;
      if (anchor) p = `\\A(?:${p})${anchor === "full" ? "\\z" : ""}`;
      const m = this.f.mod.rust;
      if (!this.statics.has(m)) this.statics.set(m, new Map());
      const tbl = this.statics.get(m)!;
      if (!tbl.has(p)) tbl.set(p, `RE_${tbl.size + 1}`);
      return tbl.get(p)!;
    } };
  }

  openPath(e: Extract<Expr, { k: "call" }>): string {
    const mode = e.args[1] ?? e.kw.mode;
    if (mode && !(mode.k === "str" && ["r", "rt"].includes(mode.v))) this.no("open() for writing or in binary mode", e.line);
    if (!this.final) { this.ty(e.args[0]); return ""; }
    return `rt::read_text(${this.sref(e.args[0])})`;
  }
  pat(e: Expr): string { return isCharLit(e) ? rustChar(e.v) : this.sref(e); }

  // ---------------------------------------------------------------- expressions
  info(e: Expr): Info {
    const val = (ty: Type, gen: (w: Type) => string): Info => ({ ty, gen: (w) => this.final ? gen(w) : "" });
    const flex = (ty: Type, gen: (w: Type) => string): Info => ({ ty, flex: true, gen: (w) => this.final ? gen(w) : "" });
    const place = (ty: Type, gen: () => string): Info => ({ ty, place: true, gen: () => this.final ? gen() : "" });
    if (!e) this.no("call with missing arguments");
    const sv = (str: () => string): Info => ({ ty: STR, gen: () => this.final ? `${paren(str())}.to_string()` : "", str });
    switch (e.k) {
      case "num": {
        if (!e.float && !/^-?\d{1,18}$/.test(e.v)) this.no("integer literal beyond 64 bits", e.line);
        return flex(e.float ? FLOAT : INT, (w) => strip(w).t === "float" ? (/[.e]|inf|nan/i.test(e.v) ? (/^\d+e/.test(e.v) ? `${e.v}_f64` : e.v) : `${e.v}.0`) : e.v);
      }
      case "str": return { ty: STR, gen: (w) => w.t === "char" ? rustChar(e.v) : zero(e) ? "String::new()" : `${rustStr(e.v)}.to_string()`, str: zero(e) ? undefined : () => rustStr(e.v), flex: zero(e) };
      case "bool": return val(BOOL, () => String(e.v));
      case "none": return flex(NONE, (w) => w.t === "opt" ? "None" : "()");
      case "regex": return val({ t: "regex" }, () => this.regex(e).name());
      case "name": return this.name(e, place);
      case "bin": return this.binary(e, val, flex);
      case "un": {
        if (e.op === "not") { if (!this.final) this.ty(e.e); return val(BOOL, () => this.truthy(e)); }
        const t = strip(this.ty(e.e));
        if (t.t === "unk") return val(UNK, () => "");
        if (e.op === "+" && !this.py && t.t === "str") return val(FLOAT, () => `rt::js_number(${this.sref(e.e)})`);
        if (t.t !== "int" && t.t !== "float") this.no(`unary ${e.op} on ${show(t)}`, e.line);
        if (e.op === "~") return val(INT, () => this.py ? `!${paren(this.int(e.e))}` : `!(${this.i32(e.e)}) as i64`);
        return flex(t, (w) => `${e.op === "-" ? "-" : ""}${paren(this.own(e.e, strip(w).t === "float" ? FLOAT : t))}`);
      }
      case "cmp": return this.compare(e, val);
      case "logic": return this.logic(e, val, flex);
      case "cond": {
        if (!this.final) this.ty(e.test);
        const t = join(this.ty(e.a), this.ty(e.b), e.line);
        return flex(t, (w) => `if ${this.truthy(e.test)} { ${this.own(e.a, w)} } else { ${this.own(e.b, w)} }`);
      }
      case "attr": return this.attr(e, val, place);
      case "index": return this.index(e, val, place);
      case "slice": return this.slice(e, val);
      case "list": {
        const ts = e.els.map((x) => this.ty(x));
        let t: Type = UNK;
        try { ts.forEach((x) => { t = join(t, x, e.line); }); }
        catch (err) { if (this.py) throw err; return flex({ t: "tuple", es: ts }, (w) => `(${e.els.map((x, i) => this.own(x, w.t === "tuple" ? w.es[i] : ts[i])).join(", ")})`); }
        return flex(list(t), (w) => {
          if (w.t === "tuple") return `(${e.els.map((x, i) => this.own(x, w.es[i])).join(", ")})`;
          return e.els.length ? `vec![${e.els.map((x) => this.own(x, w.t === "list" ? w.e : t)).join(", ")}]` : "Vec::new()";
        });
      }
      case "tuple": {
        const ts = e.els.map((x) => this.ty(x));
        return flex({ t: "tuple", es: ts }, (w) => w.t === "list" ? `vec![${e.els.map((x) => this.own(x, w.e)).join(", ")}]` : `(${e.els.map((x, i) => this.own(x, w.t === "tuple" ? w.es[i] : ts[i])).join(", ")}${e.els.length === 1 ? "," : ""})`);
      }
      case "set": {
        let t: Type = UNK;
        e.els.forEach((x) => { t = join(t, this.ty(x), e.line); });
        return flex({ t: "set", e: t }, (w) => `Set::from_iter([${e.els.map((x) => this.own(x, w.t === "set" ? w.e : t)).join(", ")}])`);
      }
      case "dict": {
        let k: Type = UNK, v: Type = UNK;
        e.keys.forEach((x) => { k = join(k, this.ty(x), e.line); });
        try { e.vals.forEach((x) => { v = join(v, this.ty(x), e.line); }); } catch { this.no("dict literal with values of different types (use a dataclass)", e.line); }
        return flex({ t: "dict", k, v }, (w) => e.keys.length ? `Dict::from_iter([${e.keys.map((x, i) => `(${this.own(x, w.t === "dict" ? w.k : k)}, ${this.own(e.vals[i], w.t === "dict" ? w.v : v)})`).join(", ")}])` : "Dict::default()");
      }
      case "record": {
        const n = this.recordFor(e);
        return flex({ t: "rec", name: n }, (w) => {
          if (w.t === "dict") return `Dict::from_iter([${e.fields.map((f) => `(${rustStr(f.name)}.to_string(), ${this.own(f.e, w.v)})`).join(", ")}])`;
          const r = this.records.get(n)!;
          return `${n} { ${r.fields.map((f) => { const x = e.fields.find((y) => y.name === f.name); if (!x) return `${ident(f.name)}: None`; const c = this.own(x.e, f.type); return c === ident(f.name) ? c : `${ident(f.name)}: ${c}`; }).join(", ")} }`;
        });
      }
      case "comp": return this.comp(e, flex);
      case "reduce": {
        if (!this.final) {
          this.bindType({ k: "name", id: e.acc }, this.ty(e.init)); this.bindShape(e.item, this.iter(e.iter).shape); this.bindType({ k: "name", id: e.acc }, this.ty(e.body));
        }
        const t = this.f.env.get(e.acc) ?? UNK;
        return val(t, () => {
          this.kinds.set(e.acc, "own");
          const init = this.own(e.init, t), it = this.lazy(e.iter), b = this.bind(e.item, it.shape, it.root === "&str");
          this.inExprLoop++;
          const body = this.own(e.body, t);
          this.inExprLoop--;
          return `{ let mut ${ident(e.acc)} = ${init}; for ${b.pat} in ${it.code} { ${b.pre.join(" ")} ${ident(e.acc)} = ${body}; } ${ident(e.acc)} }`;
        });
      }
      case "block": {
        if (!this.final) {
          const cur = this.cur;
          this.retStack.push(UNK); this.inferBlock(e.body);
          if (!diverges(e.body)) this.growRet(NONE);
          this.blockRets.set(e, this.retStack.pop()!); this.cur = cur;
        }
        const t = this.blockRets.get(e) ?? UNK;
        return val(t, () => {
          const cur = this.cur, loop = this.inExprLoop;
          this.closure++; this.inExprLoop = 0; this.retStack.push(t);
          const body = this.genBlock(e.body).join("\n");
          this.retStack.pop(); this.closure--; this.inExprLoop = loop; this.cur = cur;
          return `(|| -> ${this.rust(t)} {\n${body}\n})()`;
        });
      }
      case "fstr": {
        e.parts.forEach((p) => { if ("e" in p) { const t = this.ty(p.e); if (p.spec && !this.final) this.spec(p.spec, t, "", p.e.line); } });
        return val(STR, () => this.format(e.parts));
      }
      case "call": return this.call(e, val, flex, sv);
      case "lambda": return this.no("function values", e.line);
      case "other": return this.no(e.what, e.line);
    }
  }

  private resolving = new Set<string>();
  name(e: Extract<Expr, { k: "name" }>, place: (t: Type, g: () => string) => Info): Info {
    const t = this.f.env.get(e.id);
    if (t) return place(t, () => ident(e.id));
    const g = this.global(e.id);
    if (g) {
      const [m, n] = g;
      if (m.funcs.some((f) => f.name === n)) this.no("function values", e.line);
      const defs = m.consts.filter((c) => c.target.k === "name" && c.target.id === n);
      if (defs.length !== 1) this.no(`global \`${n}\` is assigned more than once`, e.line);
      const key = `${m.file}::${n}`;
      if (!this.consts.has(key)) {
        const saved = this.f, cur = this.cur, fin = this.final;
        if (fin) this.no(`global \`${n}\` has no inferred type`, e.line);
        if (this.resolving.has(key)) this.no(`global \`${n}\` is defined in terms of itself`, e.line);
        this.resolving.add(key);
        this.f = { ...saved, mod: m, env: new Map(), annotated: new Set(), files: new Set() };
        try { this.consts.set(key, defs[0].ann && known(defs[0].ann) ? defs[0].ann : this.ty(defs[0].value)); } finally { this.f = saved; this.cur = cur; this.resolving.delete(key); }
        if (!known(this.consts.get(key)!)) { this.consts.delete(key); this.no(`global \`${n}\` starts empty and is filled in elsewhere`, e.line); }
      }
      const c = snake(n).toUpperCase(), same = m === this.f.mod;
      const path = same ? c : `crate::${m.rust}::${c}`;
      if (defs[0].value.k === "str") return { ty: STR, gen: () => `${path}.to_string()`, str: () => path };
      return place(this.consts.get(key)!, () => isConst(defs[0].value) ? path : `(*${path})`);
    }
    if (e.id === "NaN") return { ty: FLOAT, gen: () => "f64::NAN" };
    if (e.id === "Infinity") return { ty: FLOAT, gen: () => "f64::INFINITY" };
    if (this.tolerant) return { ty: UNK, gen: () => "" };
    const imp = this.f.mod.imports.find((i) => i.as === e.id);
    this.no(imp ? `uses \`${imp.module}\`` : `uses \`${e.id}\` from outside the function`, e.line);
  }

  i32(e: Expr): string {
    const t = strip(this.ty(e));
    if (e.k === "num") return /^\d+$/.test(e.v) && Number(e.v) < 2147483648 ? e.v : `${this.int(e)}_i64 as i32`;
    return t.t === "float" ? `rt::to_i32(${this.own(e, t)})` : `${paren(this.own(e, INT))} as i32`;
  }

  binary(e: Extract<Expr, { k: "bin" }>, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val): Info {
    const { op, l, r } = e;
    let a = strip(this.ty(l)), b = strip(this.ty(r));
    if (!this.final) {
      // an unannotated parameter takes the type of what it is combined with (JS numbers are always doubles)
      if (a.t === "unk" && (b.t === "float" || (!this.py && b.t === "int" && op !== "+"))) { this.into(l, FLOAT); a = strip(this.ty(l)); }
      if (b.t === "unk" && (a.t === "float" || (!this.py && a.t === "int" && op !== "+"))) { this.into(r, FLOAT); b = strip(this.ty(r)); }
    }
    if (a.t === "unk" || b.t === "unk") return val(op === "/" ? FLOAT : a.t === "unk" ? (b.t === "float" ? FLOAT : UNK) : a.t === "float" ? FLOAT : UNK, () => "");
    const isS = (t: Type) => t.t === "str" || t.t === "char", isN = (t: Type) => t.t === "int" || t.t === "float" || (this.py && t.t === "bool");
    if (op === "+" && (isS(a) || isS(b)) && (!this.py || (isS(a) && isS(b)))) {
      return val(STR, () => {
        const flat = (x: Expr): Expr[] => x.k === "bin" && x.op === "+" && isS(strip(this.ty(x))) ? [...flat(x.l), ...flat(x.r)] : [x];
        const parts = [...flat(l), ...flat(r)];
        return parts.every((p) => strip(this.ty(p)).t === "str") ? `[${parts.map((p) => this.sref(p)).join(", ")}].concat()` : this.format(parts.map((p) => p.k === "str" ? { s: p.v } : { e: p, spec: "" }));
      });
    }
    if (this.py) {
      if (op === "+" && a.t === "list" && b.t === "list") { const t = join(a, b, e.line); return val(t, () => `{ let mut v = ${this.own(l, t)}; v.extend(${this.own(r, t)}); v }`); }
      if (op === "*" && isS(a) && b.t === "int") return val(STR, () => `${this.srecv(l)}.repeat(rt::count(${this.int(r)}))`);
      if (op === "*" && a.t === "list" && b.t === "int") {
        if (l.k === "list" && l.els.length === 1) {
          if (isShared(this.ty(l.els[0]))) this.no("`[[...]] * n` shares one inner list n times", e.line);
          return flex(a, (w) => `vec![${this.own(l.els[0], w.t === "list" ? w.e : a.e)}; rt::count(${this.int(r)})]`);
        }
        return val(a, () => `${this.place(l)}.repeat(rt::count(${this.int(r)}))`);
      }
      if (a.t === "set" && b.t === "set") {
        const t = join(a, b, e.line), m = ({ "&": "intersection", "|": "union", "-": "difference", "^": "symmetric_difference" } as any)[op];
        if (m) return val(t, () => `${this.place(l)}.${m}(${this.ref(r)}).cloned().collect::<Set<_>>()`);
      }
    }
    if (!isN(a) || !isN(b)) this.no(`\`${op}\` between ${show(a)} and ${show(b)}`, e.line);
    const fl = a.t === "float" || b.t === "float";
    const n = (x: Expr, t: Type) => { const c = strip(this.ty(x)).t === "bool" ? `${paren(this.own(x))} as i64` : this.own(x, t); return paren(c); };
    const F2 = (f: (x: string, y: string) => string): Info => val(FLOAT, () => f(strip(this.ty(l)).t === "bool" ? `(${n(l, INT)} as f64)` : n(l, FLOAT), strip(this.ty(r)).t === "bool" ? `(${n(r, INT)} as f64)` : n(r, FLOAT)));
    const nz = r.k === "num" && Number(r.v) !== 0;
    switch (op) {
      case "+": case "-":
        if (fl) return F2((x, y) => `${x} ${op} ${y}`);
        return flex(INT, (w) => strip(w).t === "float" ? `(${n(l, INT)} ${op} ${n(r, INT)}) as f64` : `${n(l, INT)} ${op} ${n(r, INT)}`);
      case "*":
        if (fl) return F2((x, y) => `${x} * ${y}`);
        return val(INT, () => this.py ? `${n(l, INT)} * ${n(r, INT)}` : `rt::js_mul(${bare(n(l, INT))}, ${bare(n(r, INT))})`);
      case "/": return F2((x, y) => !this.py || nz ? `${x} / ${y}` : `rt::truediv(${bare(x)}, ${bare(y)})`);
      case "//":
        if (fl) return F2((x, y) => `rt::ffloordiv(${bare(x)}, ${bare(y)})`);
        return val(INT, () => nz && this.nonneg(l) && this.nonneg(r) ? `${n(l, INT)} / ${n(r, INT)}` : `rt::floordiv(${bare(n(l, INT))}, ${bare(n(r, INT))})`);
      case "%":
        if (fl) return F2((x, y) => this.py ? `rt::fmodulo(${bare(x)}, ${bare(y)})` : `${x} % ${y}`);
        return val(INT, () => !this.py || (nz && this.nonneg(l) && this.nonneg(r)) ? `${n(l, INT)} % ${n(r, INT)}` : `rt::modulo(${bare(n(l, INT))}, ${bare(n(r, INT))})`);
      case "**": {
        if (!fl && this.py) {
          if (!(r.k === "num")) this.no("integer power with a variable exponent (the result may be a float)", e.line);
          return val(INT, () => `rt::ipow(${bare(n(l, INT))}, ${r.v})`);
        }
        return F2((x, y) => r.k === "num" && Number(r.v) === 2 ? `${x}.powi(2)` : this.py ? `rt::py_pow(${bare(x)}, ${bare(y)})` : `${x}.powf(${y})`);
      }
      case "&": case "|": case "^": case "<<": case ">>": case ">>>": {
        if (this.py) {
          if (fl) this.no(`\`${op}\` on floats`, e.line);
          if (op === "<<") return val(INT, () => `rt::shl(${bare(n(l, INT))}, ${bare(n(r, INT))})`);
          return val(INT, () => `${n(l, INT)} ${op} ${n(r, INT)}`);
        }
        return val(INT, () => {
          if (op === "|" && r.k === "num" && Number(r.v) === 0) return `${paren(this.i32(l))} as i64`;
          if (op === ">>>") return r.k === "num" && Number(r.v) === 0 ? `${paren(this.i32(l))} as u32 as i64` : `(${paren(this.i32(l))} as u32).wrapping_shr(${paren(this.i32(r))} as u32) as i64`;
          if (op === "<<" || op === ">>") return `(${l.k === "num" ? `${this.i32(l)} as i32` : this.i32(l)}).wrapping_sh${op === "<<" ? "l" : "r"}(${paren(this.i32(r))} as u32) as i64`;
          return `((${this.i32(l)}) ${op} (${this.i32(r)})) as i64`;
        });
      }
    }
    this.no(op === "@" ? "matrix multiplication operator" : `operator ${op}`, e.line);
  }

  compare(e: Extract<Expr, { k: "cmp" }>, val: (t: Type, g: () => string) => Info): Info {
    const { l, r } = e, a0 = this.ty(l), b0 = this.ty(r);
    let op = e.op;
    if (op === "is" || op === "isnot") {
      if (r.k !== "none") { if (["bool"].includes(b0.t)) op = op === "is" ? "==" : "!="; else this.no("identity comparison", e.line); }
      else return val(BOOL, () => a0.t === "opt" ? `${paren(this.info(l).peek?.() ?? this.info(l).gen(a0))}.is_${op === "is" ? "none" : "some"}()` : String((a0.t === "none") === (op === "is")));
    }
    const a = strip(a0), b = strip(b0);
    if (!this.final) {
      if (a.t === "unk" && (b.t === "float" || b.t === "int" || b.t === "str") && op !== "in" && op !== "notin") this.into(l, this.py || b.t === "str" ? b : FLOAT);
      if (b.t === "unk" && (a.t === "float" || a.t === "int" || a.t === "str") && op !== "in" && op !== "notin") this.into(r, this.py || a.t === "str" ? a : FLOAT);
    }
    if (a.t === "unk" || b.t === "unk") return val(BOOL, () => "");
    if (op === "in" || op === "notin") {
      const not = op === "notin" ? "!" : "";
      if (b.t === "dict") { join(a, b.k, e.line); return val(BOOL, () => `${not}${this.place(r)}.contains_key(${this.key(l, b.k)})`); }
      if (b.t === "set") { join(a, b.e, e.line); return val(BOOL, () => `${not}${this.place(r)}.contains(${this.key(l, b.e)})`); }
      if (b.t === "str") return val(BOOL, () => `${not}${this.srecv(r)}.contains(${a.t === "char" ? this.own(l, CHAR) : this.pat(l)})`);
      if (b.t === "list" || b.t === "tuple") {
        const el = b.t === "list" ? b.e : b.es.reduce((x, y) => join(x, y, e.line), UNK);
        join(a, el, e.line);
        return val(BOOL, () => {
          if (r.k === "list" || r.k === "tuple") {
            if (a.t === "char" && r.els.every(isCharLit)) return `${not}matches!(${this.own(l, CHAR)}, ${r.els.map((x: any) => rustChar(x.v)).join(" | ")})`;
            if (el.t === "str") return `${not}[${r.els.map((x) => this.sref(x)).join(", ")}].contains(&${this.sref(l)})`;
            return `${not}[${r.els.map((x) => this.own(x, el)).join(", ")}].contains(&${paren(this.own(l, el))})`;
          }
          if (b.t === "tuple") return this.no("membership test on a tuple variable", e.line);
          return el.t === "str" ? `${not}${this.place(r)}.iter().any(|v| v == ${this.sref(l)})` : `${not}${this.place(r)}.contains(&${paren(this.own(l, el))})`;
        });
      }
      this.no(`\`in\` on ${show(b)}`, e.line);
    }
    const empty = this.emptyTest(e);
    if (empty) return val(BOOL, empty);
    if ((op === "==" || op === "!=") && (a0.t === "opt" || b0.t === "opt") && a0.t !== "none" && b0.t !== "none" && known(a) && known(b)) {
      let t: Type | null = null;
      try { t = join(a, b, e.line); } catch { /* numbers against strings, below */ }
      if (t) {
        const side = (x: Expr, xt: Type) => t!.t !== "str" ? paren(this.own(x, { t: "opt", e: t! })) : xt.t === "opt" ? this.info(x).peek ? `${this.info(x).peek!()}.map(String::as_str)` : `${paren(this.info(x).gen(xt))}.as_deref()` : `Some(${this.sref(x)})`;
        return val(BOOL, () => `${side(l, a0)} ${op} ${side(r, b0)}`);
      }
    }
    const num = (t: Type) => t.t === "int" || t.t === "float" || t.t === "bool", str = (t: Type) => t.t === "str" || t.t === "char";
    if (num(a) && num(b)) {
      const t = a.t === "bool" && b.t === "bool" ? BOOL : a.t === "float" || b.t === "float" ? FLOAT : INT;
      const one = (x: Expr) => { const s = strip(this.ty(x)); const c = s.t === "bool" && t.t !== "bool" ? `${paren(this.own(x))} as i64` : this.own(x, t); return paren(c); };
      return val(BOOL, () => `${one(l)} ${op} ${one(r)}`);
    }
    if (str(a) && str(b)) return val(BOOL, () => {
      const ul = this.unitAt(l), ur = this.unitAt(r);
      // past the end JavaScript compares undefined
      const get = (u: string) => u.replace(/_ch\[(.*)\]$/s, "_ch.get($1)");
      if (ul && ur) return this.py || op !== "==" && op !== "!=" ? `${ul} ${op} ${ur}` : `${get(ul)} ${op} ${get(ur)}`;
      const ca = a.t === "char" || isCharLit(l), cb = b.t === "char" || isCharLit(r);
      if (ca && cb && (a.t === "char" || b.t === "char")) return `${paren(this.own(l, CHAR))} ${op} ${paren(this.own(r, CHAR))}`;
      return `${this.sref(l)} ${op} ${this.sref(r)}`;
    });
    if ((num(a) && str(b)) || (str(a) && num(b))) { if (op === "==" || op === "!=") return val(BOOL, () => String(op === "!=")); this.no("ordering numbers against strings", e.line); }
    if (!this.py) this.no("comparing objects by identity", e.line);
    const t = join(a, b, e.line);
    return val(BOOL, () => a.t === "list" ? `${this.place(l)}[..] ${op} ${this.place(r)}[..]` : `${this.info(l).place ? this.ref(l) : `&${paren(this.own(l, t))}`} ${op} ${this.info(r).place ? this.ref(r) : `&${paren(this.own(r, t))}`}`);
  }

  /** `len(s) == 0` and friends, without counting characters. */
  emptyTest(e: Extract<Expr, { k: "cmp" }>): (() => string) | null {
    const s = e.l.k === "attr" && e.l.name === "length" ? e.l.e : e.l.k === "call" && this.lib(e.l.fn) === "len" ? e.l.args[0] : null;
    if (!s || e.r.k !== "num" || e.r.v !== "0" || strip(this.ty(s)).t !== "str" || !["==", "!=", ">"].includes(e.op)) return null;
    return () => `${e.op === "==" ? "" : "!"}${this.srecv(s)}.is_empty()`;
  }
  /** Raw element of an indexed string, for comparisons that need no conversion. */
  unitAt(e: Expr): string | null {
    if (e.k !== "index" || e.e.k !== "name" || !this.chars.has(e.e.id)) return null;
    const v = `${ident(e.e.id)}_ch`;
    return `${v}[${this.idx(e.i, `${v}.len()`)}]`;
  }

  logic(e: Extract<Expr, { k: "logic" }>, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val): Info {
    const a = this.ty(e.l), b = this.ty(e.r);
    if (a.t === "bool" && b.t === "bool" && e.op !== "??") return val(BOOL, () => this.truthy(e));
    if (e.op === "??" || (e.op === "or" && a.t === "opt")) {
      if (a.t !== "opt") return a.t === "unk" ? val(b, () => "") : this.info(e.l);
      const t = join(a.e, b, e.line);
      return flex(t, (w) => {
        const src = this.info(e.l), c = src.place && !isCopy(a) ? `${paren(src.gen(a))}.clone()` : paren(src.gen(a));
        const filt = e.op === "or" && !zero(e.r) ? (a.e.t === "int" ? ".filter(|v| *v != 0)" : a.e.t === "float" ? ".filter(|v| *v != 0.0)" : a.e.t === "str" ? ".filter(|v| !v.is_empty())" : "") : "";
        const wt = w.t === "opt" ? t : w, conv = same(a.e, wt) ? "" : `.map(|v| ${this.coerce("v", a.e, wt)})`;
        const d = this.own(e.r, wt);
        return `${c}${filt}${conv}${zero(e.r) ? ".unwrap_or_default()" : /^-?[\d.]+$/.test(d) ? `.unwrap_or(${d})` : `.unwrap_or_else(|| ${d})`}`;
      });
    }
    // In a condition only truthiness matters, so mixed operand types are fine there.
    let t: Type;
    try { t = join(a, b, e.line); } catch { return { ty: BOOL, gen: () => this.final ? this.truthy(e) : "" }; }
    return flex(t, (w) => {
      const x = this.own(e.l, t), c = this.truthy(e.l);
      return e.op === "or" ? `if ${c} { ${this.coerce(x, t, w)} } else { ${this.own(e.r, w)} }` : `if ${c} { ${this.own(e.r, w)} } else { ${this.coerce(x, t, w)} }`;
    });
  }

  attr(e: Extract<Expr, { k: "attr" }>, val: (t: Type, g: () => string) => Info, place: typeof val): Info {
    const lib = this.lib(e);
    const C: Record<string, string> = { "math.pi": "std::f64::consts::PI", "math.e": "std::f64::consts::E", "math.inf": "f64::INFINITY", "Math.PI": "std::f64::consts::PI", "Math.E": "std::f64::consts::E", "Number.MAX_SAFE_INTEGER": "9007199254740991.0", "Number.POSITIVE_INFINITY": "f64::INFINITY", "Number.NEGATIVE_INFINITY": "f64::NEG_INFINITY" };
    if (C[lib]) return val(FLOAT, () => C[lib]);
    if (lib === "sys.argv" || lib === "process.argv") return val(list(STR), () => this.py ? "rt::argv()" : `{ let mut v = rt::argv(); v.insert(0, "node".to_string()); v }`);
    const b = strip(this.ty(e.e));
    if (b.t === "unk") return val(!this.py && e.name === "length" ? INT : UNK, () => "");
    if (!this.py && e.name === "length") {
      if (b.t === "str") return val(INT, () => e.e.k === "name" && this.chars.has(e.e.id) ? `${ident(e.e.id)}_ch.len() as i64` : `rt::js_len(${this.sref(e.e)})`);
      if (b.t === "char") return val(INT, () => "1");
      if (b.t === "list") return val(INT, () => `${this.place(e.e)}.len() as i64`);
    }
    if (!this.py && e.name === "size" && (b.t === "dict" || b.t === "set")) return val(INT, () => `${this.place(e.e)}.len() as i64`);
    if (b.t === "rec") {
      const f = this.records.get(b.name)?.fields.find((x) => x.name === e.name);
      if (!f) this.no(`\`${b.name}\` has no known field \`${e.name}\``, e.line);
      return place(f.type, () => `${this.place(e.e)}.${ident(e.name)}`);
    }
    this.no(`attribute \`.${e.name}\` of ${show(b)}`, e.line);
  }

  index(e: Extract<Expr, { k: "index" }>, val: (t: Type, g: () => string) => Info, place: typeof val): Info {
    const b = strip(this.ty(e.e));
    if (!this.final && this.ty(e.i).t === "unk" && b.t !== "dict") this.hintInt(e.i);
    switch (b.t) {
      case "unk": return val(UNK, () => "");
      case "list":
        if (!this.info(e.e).place) return val(b.e, () => `{ let v__ = ${this.own(e.e, b)}; v__[${this.idx(e.i, "v__.len()")}]${isCopy(b.e) ? "" : ".clone()"} }`);
        return place(b.e, () => `${this.place(e.e)}[${this.idx(e.i, `${this.place(e.e)}.len()`)}]`);
      case "tuple": {
        if (e.i.k !== "num") this.no("tuple index that is not a constant", e.line);
        const i = Number(e.i.v);
        if (!b.es[i]) this.no("tuple index out of range", e.line);
        return place(b.es[i], () => `${this.place(e.e)}.${i}`);
      }
      case "dict": {
        const kt = this.ty(e.i);
        if (!this.final) this.into(e.e, { ...b, k: join(b.k, kt, e.line) });
        if (!this.py) return this.lookup(() => `${this.place(e.e)}.get(${this.key(e.i, b.k)})`, b.v);
        if (b.d === "counter") return val(b.v, () => `${this.place(e.e)}.get(${this.key(e.i, b.k)}).copied().unwrap_or_default()`);
        if (b.d === "default") return place(b.v, () => { const r = root(e.e); this.needMut.add(r); const s = this.slot(e.e, b, e.i); return isCopy(b.v) ? `*${s}` : s; });
        return place(b.v, () => `${this.place(e.e)}[${this.key(e.i, b.k)}]`);
      }
      case "str": return val(this.py ? CHAR : CHAR, () => {
        if (e.e.k === "name" && this.chars.has(e.e.id)) {
          const v = `${ident(e.e.id)}_ch`, c = `${v}[${this.idx(e.i, `${v}.len()`)}]`;
          return this.py ? c : `rt::unit(${c})`;
        }
        if (!this.py) return `rt::unit(${this.srecv(e.e)}.encode_utf16().nth(${this.idx(e.i, "0")}).expect("RangeError: string index out of range"))`;
        return `rt::char_at(${this.sref(e.e)}, ${this.int(e.i)})`;
      });
      case "match": {
        if (e.i.k !== "num") this.no("match group by name", e.line);
        const i = e.i.v;
        return { ty: STR, gen: () => "", str: () => `${this.place(e.e)}.get(${i}).map_or("", |g| g.as_str())` };
      }
    }
    this.no(`indexing ${show(b)}`, e.line);
  }
  lookup(get: () => string, v: Type): Info {
    if (isCopy(v)) return { ty: opt(v), gen: () => this.final ? `${get()}.copied()` : "" };
    return { ty: opt(v), gen: () => this.final ? `${get()}.cloned()` : "", peek: get };
  }
  /** `&mut` slot of a dict entry, created on demand. */
  slot(d: Expr, t: Extract<Type, { t: "dict" }>, k: Expr): string {
    const m = this.mutPlace(d), arg = d.k === "name" && this.kinds.get(d.id) === "mutref" ? m : `&mut ${m}`;
    return t.k.t === "str" ? `rt::slot_str(${arg}, ${this.sref(k)})` : `rt::slot(${arg}, ${this.own(k, t.k)})`;
  }

  slice(e: Extract<Expr, { k: "slice" }>, val: (t: Type, g: () => string) => Info): Info {
    const t = strip(this.ty(e.e));
    [e.lo, e.hi].forEach((x) => { if (x && !this.final) { this.ty(x); this.hintInt(x); } });
    if (e.step && !(e.step.k === "un" && e.step.op === "-" && e.step.e.k === "num" && e.step.e.v === "1" && !e.lo && !e.hi)) {
      if (t.t === "list" && e.step.k === "num" && !e.hi) return val(t, () => `${this.place(e.e)}.iter().skip(${e.lo ? `rt::count(${this.int(e.lo!)})` : "0"}).step_by(${(e.step as any).v}).cloned().collect::<Vec<_>>()`);
      this.no("slice with a step", e.line);
    }
    const o = (x: Expr | null) => x ? `Some(${this.int(x)})` : "None";
    if (t.t === "unk") return val(UNK, () => "");
    if (t.t === "list") {
      if (e.step) return val(t, () => `${this.place(e.e)}.iter().rev().cloned().collect::<Vec<_>>()`);
      if (!this.info(e.e).place) return val(t, () => `{ let v__ = ${this.own(e.e, t)}; v__[rt::bounds(${o(e.lo)}, ${o(e.hi)}, v__.len())].to_vec() }`);
      return val(t, () => !e.lo && !e.hi ? `${this.place(e.e)}.to_vec()` : `${this.place(e.e)}[rt::bounds(${o(e.lo)}, ${o(e.hi)}, ${this.place(e.e)}.len())].to_vec()`);
    }
    if (t.t === "str") {
      if (e.step) return val(STR, () => `${this.srecv(e.e)}.chars().rev().collect::<String>()`);
      return val(STR, () => e.e.k === "name" && this.chars.has(e.e.id)
        ? (this.py ? `${ident(e.e.id)}_ch[rt::bounds(${o(e.lo)}, ${o(e.hi)}, ${ident(e.e.id)}_ch.len())].iter().collect::<String>()` : `rt::utf16(&${ident(e.e.id)}_ch[rt::bounds(${o(e.lo)}, ${o(e.hi)}, ${ident(e.e.id)}_ch.len())])`)
        : `rt::${this.py ? "py" : "js"}_slice(${this.sref(e.e)}, ${o(e.lo)}, ${o(e.hi)})`);
    }
    this.no(`slicing ${show(t)}`, e.line);
  }

  comp(e: Extract<Expr, { k: "comp" }>, flex: (t: Type, g: (w: Type) => string) => Info): Info {
    if (!this.final) this.inferGens(e);
    const k = this.ty(e.elt), v = e.val ? this.ty(e.val) : UNK;
    const t: Type = e.kind === "dict" ? { t: "dict", k, v } : e.kind === "set" ? { t: "set", e: k } : list(k);
    return flex(t, (w) => {
      const want = strip(w);
      if (e.kind === "dict") { const d = want.t === "dict" ? want : t as any; return `{ let mut out = Dict::default(); ${this.loops(e.gens, () => `out.insert(${this.own(e.elt, d.k)}, ${this.own(e.val!, d.v)});`)} out }`; }
      const el = want.t === "list" || want.t === "set" ? want.e : k;
      if (e.kind === "set") { this.hashable(el); return `{ let mut out = Set::default(); ${this.loops(e.gens, () => `out.insert(${this.own(e.elt, el)});`)} out }`; }
      if (e.gens.length === 1 && !e.gens[0].ifs.length) {
        const it = this.iter(e.gens[0].iter), b = this.bind(e.gens[0].target, it.shape, it.root === "&str");
        this.inExprLoop++;
        const x = this.own(e.elt, el);
        this.inExprLoop--;
        return `${this.chain(it)}.map(|${b.pat}| ${b.pre.length ? `{ ${b.pre.join(" ")} ${x} }` : x}).collect::<Vec<_>>()`;
      }
      return `{ let mut out = Vec::new(); ${this.loops(e.gens, () => `out.push(${this.own(e.elt, el)});`)} out }`;
    });
  }

  // ---------------------------------------------------------------- formatting
  spec(spec: string, t: Type, code: string, line?: number): { f: string; a: string } {
    const s = strip(t);
    const m = /^(?:(.)?([<>^]))?([+]?)(0?)(\d*)(,?)(?:\.(\d+))?([dfs%]?)$/.exec(spec);
    if (spec === "!r" ) return { f: "{}", a: `rt::Repr::repr(&${paren(code)})` };
    if (!m || (m[8] === "f" || m[7] !== undefined || m[8] === "%") && s.t !== "float" && s.t !== "int") this.no(`format spec \`${spec}\``, line);
    const [, fill, align, sign, z, width, comma, prec, kind] = m;
    if (m[7] !== undefined && !kind) this.no(`format spec \`${spec}\``, line);
    const pad = `${fill ?? ""}${align ?? ""}`, num = s.t === "int" || s.t === "float";
    let a = code, f = "";
    if (kind === "f" || kind === "%") {
      f = `.${prec ?? 6}`;
      if (s.t === "int") a = `${paren(a)} as f64`;
      if (kind === "%") a = `${paren(a)} * 100.0`;
    } else if (s.t === "float") { a = `rt::py_float(${a})`; if (!kind && width && !align) return { f: `{:>${width}}`, a }; }
    if (comma || kind === "%") {
      a = `format!("{:${sign}${f}}", ${a})`;
      if (comma) a = `rt::commas(${a})`;
      if (kind === "%") a = `${a} + "%"`;
      return { f: width ? `{:${pad || (num ? ">" : "")}${width}}` : "{}", a };
    }
    const body = `${pad}${sign}${z}${width}${f}`;
    return { f: body ? `{:${body}}` : "{}", a };
  }
  /** Display form of a value as `str(x)` / template literal would print it. */
  disp(e: Expr): string {
    const t = this.ty(e), s = strip(t);
    switch (s.t) {
      case "str": return this.sref(e);
      case "int": case "char": return this.own(e, s);
      case "float": return `rt::${this.py ? "py_float" : "js_num"}(${this.own(e, s)})`;
      case "bool": return this.py ? `rt::Repr::repr(&${paren(this.own(e, s))})` : this.own(e, s);
      case "list": case "tuple": case "dict": if (this.py) return `rt::Repr::repr(${s.t === "list" ? `&${this.place(e)}[..]` : this.ref(e)})`;
    }
    this.no(`printing ${show(s)}`, e.line);
  }
  fmt(parts: ({ s: string } | { e: Expr; spec: string })[]): { f: string; args: string[] } {
    let f = "";
    const args: string[] = [];
    for (const p of parts) {
      if ("s" in p) { f += rustStr(p.s).slice(1, -1).replace(/[{}]/g, "$&$&").replace(/\\u\{\{(\w+)\}\}/g, "\\u{$1}"); continue; }
      if (p.spec) { const t = strip(this.ty(p.e)), r = this.spec(p.spec, t, t.t === "str" ? this.sref(p.e) : this.own(p.e, t), p.e.line); f += r.f; args.push(r.a); }
      else { f += "{}"; args.push(this.disp(p.e)); }
    }
    return { f, args };
  }
  format(parts: ({ s: string } | { e: Expr; spec: string })[]): string {
    const { f, args } = this.fmt(parts);
    return args.length ? `format!("${f}", ${args.join(", ")})` : `"${f.replace(/\{\{/g, "{").replace(/\}\}/g, "}")}".to_string()`;
  }

  // ---------------------------------------------------------------- calls
  callFn(id: string, e: Extract<Expr, { k: "call" }>, val: (t: Type, g: () => string) => Info): Info {
    const t = this.fns.get(id);
    if (!t) this.no(`calls \`${id.split("::")[1]}\`, which cannot be ported${this.failed.has(id) ? ` (${this.failed.get(id)!.reason})` : ""}`, e.line);
    const ps = t.fn.params;
    if (e.args.length > ps.length) this.no("more arguments than parameters", e.line);
    const argOf = (i: number): Expr | null => e.args[i] ?? e.kw[ps[i].name] ?? ps[i].def;
    if (!this.final) {
      ps.forEach((p, i) => {
        const a = e.args[i] ?? e.kw[p.name];
        if (!a || t.annotated.has(p.name)) { if (a) this.ty(a); return; }
        const at = this.ty(a), old = t.env.get(p.name)!;
        if (at.t === "unk") { if (known(old)) this.into(a, old); return; }
        let next: Type;
        try { next = join(old, !this.py && at.t === "int" ? FLOAT : at, e.line); } catch (err) { if (this.tolerant) return; throw err; }
        if (!same(next, old)) { t.env.set(p.name, next); this.changed = true; if (this.tolerant) this.evidenceChanged = true; }
      });
    }
    return val(t.ret, () => {
      const args = ps.map((p, i) => {
        const a = argOf(i), pt = t.env.get(p.name)!;
        if (!a) return pt.t === "opt" ? (isCopy(pt) ? "None" : "&None") : this.no(`missing argument \`${p.name}\``, e.line);
        if (isCopy(pt)) return this.own(a, pt);
        if (t.mutParams.has(p.name)) {
          if (!this.info(a).place) return `&mut ${paren(this.own(a, pt))}`;
          const m = this.mutPlace(a);
          return a.k === "name" && this.kinds.get(a.id) === "mutref" ? m : `&mut ${m}`;
        }
        if (pt.t === "str") return this.sref(a);
        if (pt.t === "opt" || !same(this.ty(a), pt)) return `&${paren(this.own(a, pt))}`;
        return this.ref(a);
      });
      const m = t.mod.rust, here = this.f.mod.rust;
      return `${m === here ? "" : `crate::${m}::`}${snake(t.fn.name)}(${args.join(", ")})`;
    });
  }

  /** Code of a comparison between two elements under an optional key lambda. */
  cmpBy(el: Type, key: Expr | null, rev: boolean, line?: number): { a: string; b: string; code: string } {
    let [x, y] = rev ? ["b", "a"] : ["a", "b"];
    const fcmp = (t: Type, p: string, q: string) => t.t === "float" ? `rt::fcmp(${p}, ${q})` : null;
    if (!key) {
      if (el.t === "float") return { a: "a", b: "b", code: `rt::fcmp(*${x}, *${y})` };
      return { a: "a", b: "b", code: JSON.stringify(el).includes('"float"') ? `${x}.partial_cmp(${y}).unwrap_or(std::cmp::Ordering::Equal)` : `${x}.cmp(${y})` };
    }
    if (key.k === "attr" || key.k === "name") {
      if (key.k === "name" && key.id === "len") { const c = el.t === "str" ? ".chars().count()" : ".len()"; return { a: "a", b: "b", code: `${x}${c}.cmp(&${y}${c})` }; }
      if (key.k === "attr" && key.e.k === "name") { const d = this.f.env.get(key.e.id); if (d?.t === "dict" && key.name === "get") key = { k: "lambda", params: ["__k"], body: { k: "call", fn: key, args: [{ k: "name", id: "__k" }], kw: {} } }; }
    }
    if (key.k !== "lambda" || key.params.length !== 1) this.no("sort key that is not a lambda", line);
    const p = key.params[0];
    if (!this.final) { this.bindType({ k: "name", id: p }, el); this.ty(key.body); return { a: "", b: "", code: "" }; }
    const side = (body: Expr, v: string): Expr => JSON.parse(JSON.stringify(body), (_k, n) => n && n.k === "name" && n.id === p ? { ...n, id: v } : n);
    for (const v of ["a", "b"]) { this.f.env.set(`__${v}`, el); this.kinds.set(`__${v}`, "ref"); }
    const parts = (key.body.k === "tuple" ? key.body.els : [key.body]).map((b) => {
      let [p1, q1] = [`__${x}`, `__${y}`];
      if (b.k === "un" && b.op === "-") { b = b.e; [p1, q1] = [q1, p1]; }
      const l = side(b, p1), r = side(b, q1), t = this.ty(l);
      if (t.t === "str") return `${this.sref(l)}.cmp(${this.sref(r)})`;
      if (t.t === "opt") return `${paren(this.own(l))}.partial_cmp(&${paren(this.own(r))}).unwrap_or(std::cmp::Ordering::Equal)`;
      if (!isCopy(t)) return `${paren(this.own(l))}.partial_cmp(&${paren(this.own(r))}).unwrap_or(std::cmp::Ordering::Equal)`;
      return fcmp(t, this.own(l), this.own(r)) ?? `${paren(this.own(l))}.cmp(&${paren(this.own(r))})`;
    });
    const d = isCopy(el) ? "&" : "";
    for (const v of ["a", "b"]) this.f.env.delete(`__${v}`);
    return { a: `${d}__a`, b: `${d}__b`, code: parts.map((c, i) => i ? `.then_with(|| ${c})` : c).join("") };
  }
  sortCall(recv: string, el: Type, key: Expr | null, rev: boolean, line?: number): string {
    if (!key && !rev && el.t !== "float" && !JSON.stringify(el).includes('"float"')) return `${recv}.sort()`;
    const c = this.cmpBy(el, key, rev, line);
    return `${recv}.sort_by(|${c.a}, ${c.b}| ${c.code})`;
  }
  jsSort(recv: string, el: Type, cmp: Expr | undefined, line?: number): string {
    if (!cmp) { if (el.t !== "str") this.no(".sort() without a comparator sorts numbers as text", line); return `${recv}.sort()`; }
    if (cmp.k !== "lambda" || cmp.params.length !== 2) this.no("sort comparator that is not an inline function", line);
    const [a, b] = cmp.params;
    cmp.params.forEach((p) => this.kinds.set(p, isCopy(el) ? "own" : "ref"));
    const d = isCopy(el) ? "&" : "", t = this.ty(cmp.body);
    this.inExprLoop++;
    const body = t.t === "int" ? `${paren(this.own(cmp.body, INT))}.cmp(&0)` : `rt::ord(${this.own(cmp.body, FLOAT)})`;
    this.inExprLoop--;
    return `${recv}.sort_by(|${d}${ident(a)}, ${d}${ident(b)}| ${body})`;
  }

  call(e: Extract<Expr, { k: "call" }>, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val, sv: (s: () => string) => Info): Info {
    const id = this.findFn(e.fn);
    if (id) return this.callFn(id, e, val);
    const n = this.lib(e.fn), a = e.args, A = a[0];
    const T = (x: Expr) => strip(this.ty(x));
    const numT = (): Type => a.map(T).reduce((x, y) => join(x, y.t === "bool" ? INT : y, e.line), UNK);

    if (n === "next" && A?.k === "comp") {
      if (!this.final) this.inferGens(A);
      const el = this.ty(A.elt), d = a[1], t = !d ? el : join(el, this.ty(d), e.line);
      const find = () => `'next: { ${this.loops(A.gens, () => `break 'next Some(${this.own(A.elt, strip(t))});`)} None }`;
      return val(t, () => !d ? `${find()}.expect("StopIteration: ")` : t.t === "opt" ? (d.k === "none" ? find() : `${find()}.or(${this.own(d, t)})`) : `${find()}.unwrap_or_else(|| ${this.own(d, t)})`);
    }
    if (this.py) {
      const r = this.pyCall(e, n, val, flex, sv, T, numT);
      if (r) return r;
    } else {
      const r = this.jsCall(e, n, val, flex, sv, T, numT);
      if (r) return r;
    }
    if (e.fn.k === "attr" && !(e.fn.e.k === "name" && !this.f.env.has(e.fn.e.id) && !this.global(e.fn.e.id))) {
      const r = this.method(e, e.fn.e, e.fn.name, val, flex, sv);
      if (r) return r;
      const t = this.ty(e.fn.e);
      if (t.t === "unk") return val(UNK, () => "");
      this.no(`method \`.${e.fn.name}()\` on ${show(t)}`, e.line);
    }
    if (this.tolerant) { a.forEach((x) => this.ty(x)); return val(UNK, () => ""); }
    if (e.fn.k === "name" && this.records.has(e.fn.id) && this.py) {
      const r = this.records.get(e.fn.id)!, name = e.fn.id;
      return val({ t: "rec", name }, () => `${name} { ${r.fields.map((f, i) => `${ident(f.name)}: ${this.own(a[i] ?? e.kw[f.name] ?? this.no(`missing field ${f.name}`, e.line), f.type)}`).join(", ")} }`);
    }
    this.no(`calls \`${n || "a computed function"}\``, e.line);
  }

  minmax(e: Extract<Expr, { k: "call" }>, max: boolean, val: (t: Type, g: () => string) => Info): Info {
    const key = e.kw.key ?? null, A = e.args[0], f = `rt::f${max ? "max" : "min"}`, m = max ? "max" : "min";
    if (e.args.length === 1) {
      const it = this.iter(A), el = this.shapeType(it.shape), def = e.kw.default;
      if (!this.final && key) this.cmpBy(el, key, false, e.line);
      const t = def ? join(el, this.ty(def), e.line) : el;
      return val(t, () => {
        const end = def ? (isCopy(t) ? `.unwrap_or(${this.own(def, t)})` : `.unwrap_or_else(|| ${this.own(def, t)})`) : `.expect("ValueError: ${m}() iterable argument is empty")`;
        const i2 = this.iter(A), strs = i2.root === "&str";
        const src = i2.shape.m === "ref" ? `${this.chain(i2)}${isCopy(el) ? ".copied()" : ""}` : i2.shape.m === "val" ? this.chain(i2) : `${paren(this.own({ k: "call", fn: { k: "name", id: "list" }, args: [A], kw: {} }))}.into_iter()`;
        const back = strs ? ".map(|v| v.to_string())" : i2.shape.m === "ref" && !isCopy(el) ? ".cloned()" : "";
        if (!key && el.t === "int") return `${src}.${m}()${end}`;
        if (!key && el.t === "float") return `${src}.reduce(${f})${end}`;
        const c = this.cmpBy(el, key, false, e.line), op = max ? "Greater" : "Less"; // keeps the first of equals, as Python does
        return `${src}.reduce(|old, new| { let (${c.a}, ${c.b}) = (&new, &old); if ${c.code} == std::cmp::Ordering::${op} { new } else { old } })${back}${end}`;
      });
    }
    const t = e.args.map((x) => strip(this.ty(x))).reduce((x, y) => join(x, y, e.line), UNK);
    if (key || (t.t !== "int" && t.t !== "float" && t.t !== "unk")) this.no(`${m}() of ${show(t)} values`, e.line);
    return val(t, () => e.args.map((x) => this.own(x, t)).reduce((x, y) => t.t === "int" ? `${/^-?\d+$/.test(x) ? `${x}_i64`.replace(/^(-.*)$/, "($1)") : paren(x)}.${m}(${y})` : `${f}(${x}, ${y})`));
  }

  pyCall(e: Extract<Expr, { k: "call" }>, n: string, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val, sv: (s: () => string) => Info, T: (x: Expr) => Type, numT: () => Type): Info | null {
    const a = e.args, A = a[0];
    switch (n) {
      case "len": {
        const t = T(A);
        if (t.t === "char") return val(INT, () => "1");
        if (t.t === "tuple") return val(INT, () => String(t.es.length));
        return val(INT, () => t.t === "str" ? (A.k === "name" && this.chars.has(A.id) ? `${ident(A.id)}_ch.len() as i64` : `${this.srecv(A)}.chars().count() as i64`) : `${this.place(A)}.len() as i64`);
      }
      case "abs": { const t = T(A); return val(t, () => `${paren(t.t === "int" && A.k === "num" ? `${A.v}_i64` : this.own(A, t))}.abs()`); }
      case "min": case "max": return this.minmax(e, n === "max", val);
      case "sum": {
        const it = this.iter(A), start = a[1];
        const el = A.k === "comp" ? this.ty(A.elt) : this.shapeType(it.shape);
        if (!this.final && A.k === "comp") this.inferGens(A);
        const t: Type = el.t === "bool" ? INT : start ? join(strip(el), T(start), e.line) : strip(el);
        if (!["int", "float", "unk"].includes(t.t)) this.no(`sum() of ${show(el)}`, e.line);
        return val(t, () => {
          const add = (x: Expr) => t.t === "float" ? `acc.add(${this.own(x, FLOAT)});` : `acc += ${el.t === "bool" ? `${paren(this.own(x))} as i64` : this.own(x, INT)};`;
          const wrap = (loop: string) => t.t === "float" ? `{ let mut acc = rt::FSum::default(); ${start ? `acc.add(${this.own(start, FLOAT)}); ` : ""}${loop} acc.get() }` : `{ let mut acc = ${start ? this.int(start) : "0i64"}; ${loop} acc }`;
          if (A.k === "comp" && A.kind !== "set") return wrap(this.loops(A.gens, () => add(A.elt)));
          const i2 = this.iter(A);
          if (t.t === "int" && el.t === "int" && !start) return `${this.chain(i2)}.sum::<i64>()`;
          const pat = i2.shape.m === "ref" ? "&v" : "v";
          if (t.t === "float" && el.t === "float" && !start) return `rt::fsum(${this.chain(i2)}${i2.shape.m === "ref" ? ".copied()" : ""})`;
          return wrap(`for ${pat} in ${i2.code} { ${t.t === "float" ? `acc.add(${el.t === "int" ? "v as f64" : "v"});` : `acc += v${el.t === "bool" ? " as i64" : ""};`} }`);
        });
      }
      case "any": case "all": return this.anyAll(e, n === "any", val);
      case "sorted": case "list": case "set": case "tuple": case "reversed": {
        if (!A) return flex(n === "set" ? { t: "set", e: UNK } : list(UNK), () => n === "set" ? "Set::default()" : "Vec::new()");
        const key = e.kw.key ?? null, rev = e.kw.reverse;
        if (rev && rev.k !== "bool") this.no("sorted(reverse=<variable>)", e.line);
        const src = n === "reversed" ? e : A, it = this.iter(src), el = this.shapeType(it.shape);
        if (n === "tuple") this.no("tuple() of variable length", e.line);
        if (!this.final && key && n === "sorted") this.cmpBy(el, key, false, e.line);
        const t: Type = n === "set" ? { t: "set", e: el } : list(el);
        return val(t, () => {
          const c = `${this.chain(this.iter(src))}${this.ownItem(it.shape, it.root === "&str")}.collect::<${n === "set" ? "Set<_>" : "Vec<_>"}>()`;
          if (n !== "sorted") return c;
          return `{ let mut v = ${c}; ${this.sortCall("v", el, key, rev?.k === "bool" && rev.v, e.line)}; v }`;
        });
      }
      case "dict": case "collections.OrderedDict": {
        if (!A && !Object.keys(e.kw).length) return flex({ t: "dict", k: UNK, v: UNK }, () => "Dict::default()");
        const t = A && T(A);
        if (t?.t === "dict") return val({ t: "dict", k: t.k, v: t.v }, () => this.own(A, t));
        if (A) { const it = this.iter(A), s = this.shapeType(it.shape); if (s.t === "tuple" && s.es.length === 2) return val({ t: "dict", k: s.es[0], v: s.es[1] }, () => `${this.chain(this.iter(A))}${this.ownItem(it.shape, it.root === "&str")}.collect::<Dict<_, _>>()`); if (s.t === "unk") return val({ t: "dict", k: UNK, v: UNK }, () => ""); }
        return this.no("dict() call", e.line);
      }
      case "collections.defaultdict": {
        const f = A && dotted(A), v: Type | undefined = ({ int: INT, float: FLOAT, str: STR, list: list(UNK), set: { t: "set", e: UNK }, dict: { t: "dict", k: UNK, v: UNK } } as any)[f ?? ""];
        if (!v) this.no("defaultdict with a custom factory", e.line);
        return flex({ t: "dict", k: UNK, v, d: "default" }, () => "Dict::default()");
      }
      case "collections.deque": {
        if (a.length > 1 || e.kw.maxlen) this.no("deque with a maximum length", e.line);
        if (!A) return flex({ t: "list", e: UNK, dq: true }, () => "std::collections::VecDeque::new()");
        const it = this.iter(A);
        return val({ t: "list", e: this.shapeType(it.shape), dq: true }, () => `${this.chain(this.iter(A))}${this.ownItem(it.shape, it.root === "&str")}.collect::<std::collections::VecDeque<_>>()`);
      }
      case "collections.Counter": {
        if (!A) return flex({ t: "dict", k: UNK, v: INT, d: "counter" }, () => "Dict::default()");
        const el = A.k === "comp" ? (this.final || this.inferGens(A), this.ty(A.elt)) : this.shapeType(this.iter(A).shape);
        return val({ t: "dict", k: el, v: INT, d: "counter" }, () => {
          const add = (k: string, isStr: boolean) => isStr ? `*rt::slot_str(&mut out, ${k}) += 1;` : `*rt::slot(&mut out, ${k}) += 1;`;
          if (A.k === "comp") return `{ let mut out: Dict<${this.rust(el)}, i64> = Dict::default(); ${this.loops(A.gens, () => add(el.t === "str" ? this.sref(A.elt) : this.own(A.elt, el), el.t === "str"))} out }`;
          const it = this.iter(A), ref = it.shape.m === "ref";
          return `{ let mut out: Dict<${this.rust(el)}, i64> = Dict::default(); for k in ${it.code} { ${add(el.t === "str" ? (it.root === "&str" ? "k" : "k.as_str()") : ref ? "k.clone()" : "k", el.t === "str")} } out }`;
        });
      }
      case "int": {
        const t = A ? T(A) : INT;
        if (!A) return val(INT, () => "0");
        if (a.length > 1 || e.kw.base) this.no("int() with a base", e.line);
        return val(INT, () => t.t === "str" || t.t === "char" ? `rt::parse_int(${this.sref(A)})` : t.t === "int" ? this.own(A, INT) : `${paren(this.own(A, t))} as i64`);
      }
      case "float": {
        if (A?.k === "str" && /^[+-]?inf$/.test(A.v)) return val(FLOAT, () => A.v.startsWith("-") ? "f64::NEG_INFINITY" : "f64::INFINITY");
        const t = A ? T(A) : INT;
        return val(FLOAT, () => !A ? "0.0" : t.t === "str" ? `rt::parse_float(${this.sref(A)})` : t.t === "bool" ? `${paren(this.own(A))} as i64 as f64` : this.float(A));
      }
      case "str": { if (!A) return val(STR, () => "String::new()"); const t = T(A); return val(STR, () => t.t === "str" ? this.own(A, STR) : t.t === "float" || t.t === "bool" || !isCopy(t) ? this.disp(A) : `${paren(this.own(A, t))}.to_string()`); }
      case "bool": this.ty(A); return val(BOOL, () => this.truthy(A));
      case "ord": { const t = T(A); return val(INT, () => `${t.t === "char" || isCharLit(A) ? this.own(A, CHAR) : `rt::char_at(${this.sref(A)}, 0)`} as i64`); }
      case "chr": this.ty(A); return val(CHAR, () => `char::from_u32(${paren(this.int(A))} as u32).expect("ValueError: chr() arg not in range")`);
      case "round": { const t = T(A); return a[1] ? val(t, () => t.t === "int" ? this.own(A, t) : `rt::round_to(${this.float(A)}, ${this.int(a[1])})`) : val(INT, () => t.t === "int" ? this.own(A, t) : `${paren(this.float(A))}.round_ties_even() as i64`); }
      case "divmod": { const t = numT(); if (t.t !== "int" && t.t !== "unk") this.no("divmod() of floats", e.line); return val({ t: "tuple", es: [INT, INT] }, () => `(rt::floordiv(${this.int(A)}, ${this.int(a[1])}), rt::modulo(${this.int(A)}, ${this.int(a[1])}))`); }
      case "pow": if (a.length === 3) { a.forEach(T); return val(INT, () => `rt::powmod(${a.map((x) => this.int(x)).join(", ")})`); } return this.info({ k: "bin", op: "**", l: A, r: a[1], line: e.line });
      case "map": {
        const f = dotted(A), it = this.iter(a[1]), el = this.shapeType(it.shape), v = this.fresh("m", el);
        const body: Expr = A.k === "lambda" ? A.body : { k: "call", fn: A, args: [{ k: "name", id: v }], kw: {} };
        if (A.k === "lambda") this.bindType({ k: "name", id: A.params[0] }, el); else if (!f) this.no("map() over a computed function", e.line);
        return this.comp({ k: "comp", kind: "list", elt: body, gens: [{ target: { k: "name", id: A.k === "lambda" ? A.params[0] : v }, iter: a[1], ifs: [] }] }, flex);
      }
      case "range": case "enumerate": case "zip": { const it = this.iter(e); return val(list(this.shapeType(it.shape)), () => `${this.chain(this.iter(e))}${this.ownItem(it.shape, false)}.collect::<Vec<_>>()`); }
      case "print": {
        if (!this.standalone && !this.tolerant) this.no("prints to stdout (port the computation, keep the printing)", e.line);
        const sep = e.kw.sep, end = e.kw.end, err = e.kw.file && dotted(e.kw.file) === "sys.stderr";
        if ((sep && sep.k !== "str") || (end && end.k !== "str") || (e.kw.file && !err)) this.no("print() with computed options", e.line);
        a.forEach((x) => this.ty(x));
        return val(NONE, () => {
          const parts = a.flatMap((x, i) => [...(i ? [{ s: sep?.k === "str" ? sep.v : " " }] : []), ...(x.k === "fstr" ? x.parts : x.k === "str" ? [{ s: x.v }] : [{ e: x, spec: "" }])]);
          if (end?.k === "str") parts.push({ s: end.v });
          const { f, args } = this.fmt(parts);
          return `${err ? "e" : ""}print${end ? "" : "ln"}!(${f || args.length ? `"${f}"` : ""}${args.map((x) => `, ${x}`).join("")})`;
        });
      }
      case "sys.exit": if (!this.standalone) this.no("sys.exit()", e.line); if (A) this.ty(A); return val(NONE, () => A && T(A).t === "str" ? `{ eprintln!("{}", ${this.sref(A)}); std::process::exit(1) }` : `std::process::exit(${A ? `${paren(this.int(A))} as i32` : "0"})`);
      case "open": if (!this.standalone) this.no("file I/O (port the parsing, keep the I/O)", e.line); this.openPath(e); return val(STR, () => this.openPath(e));
      case "re.compile": { const r = this.regex(e); return val({ t: "regex" }, () => r.name()); }
      case "re.search": case "re.match": case "re.fullmatch": return this.reMatch(A, a[1], n.slice(3), val, a[2] ?? e.kw.flags);
      case "re.findall": { const r = this.iter(e); this.ty(a[1]); return val(list(this.shapeType(r.shape)), () => `${this.iter(e).code}.map(str::to_string).collect::<Vec<_>>()`); }
      case "re.sub": return this.reSub(A, a[1], a[2], val, a[3] ?? e.kw.flags, e.line);
      case "re.split": { const r = this.regex(A); if (r.groups) this.no("re.split() with groups", e.line); this.ty(a[1]); return val(list(STR), () => `${r.name()}.split(${this.sref(a[1])}).map(str::to_string).collect::<Vec<_>>()`); }
    }
    if (n.startsWith("math.")) {
      const f = n.slice(5);
      a.forEach((x) => { const t = T(x); if (!["int", "float", "unk", "bool"].includes(t.t)) this.no(`${n}() of ${show(t)}`, e.line); });
      if (MATH1[f]) return val(FLOAT, () => { if (["sqrt", "log2", "log10"].includes(f)) this.notes.add("math.sqrt/log of a negative number returns NaN in Rust instead of raising ValueError."); return `${paren(this.float(A))}.${MATH1[f]}()`; });
      if (f === "log") return val(FLOAT, () => { this.notes.add("math.sqrt/log of a negative number returns NaN in Rust instead of raising ValueError."); return a[1] ? `${paren(this.float(A))}.ln() / ${paren(this.float(a[1]))}.ln()` : `${paren(this.float(A))}.ln()`; });
      if (f === "floor" || f === "ceil" || f === "trunc") return val(INT, () => T(A).t === "int" ? this.int(A) : `${paren(this.float(A))}.${f}() as i64`);
      if (f === "pow" || f === "atan2" || f === "hypot") return val(FLOAT, () => `${paren(this.float(A))}.${f === "pow" ? "powf" : f}(${this.float(a[1])})`);
      if (f === "isnan" || f === "isinf") return val(BOOL, () => `${paren(this.float(A))}.is_${f === "isnan" ? "nan" : "infinite"}()`);
    }
    return null;
  }
  /** A helper binding whose name depends only on its position, so repeated visits agree. */
  fresh(prefix: string, t: Type): string { const n = `${prefix}_${this.cur?.line ?? 0}`; if (!this.f.env.has(n)) this.f.env.set(n, t); else this.grow(n, t); return n; }

  ownItem(s: Shape, strs: boolean): string {
    if (strs) return ".map(str::to_string)";
    if (s.m === "val") return "";
    if (s.m === "ref") return isCopy(s.t) ? ".copied()" : ".cloned()";
    if (s.m === "usize") return ".map(|i| i as i64)";
    if (s.m !== "tup") return "";
    const names = s.es.map((_, i) => String.fromCharCode(97 + i));
    const one = (x: Shape, n: string): string => x.m === "usize" ? `${n} as i64` : x.m === "ref" ? (isCopy(x.t) ? `*${n}` : `${n}.clone()`) : x.m === "val" ? n : x.m !== "tup" ? n : `(${x.es.map((y, i) => one(y, `${n}.${i}`)).join(", ")})`;
    return `.map(|(${names.join(", ")})| (${s.es.map((x, i) => one(x, names[i])).join(", ")}))`;
  }
  anyAll(e: Extract<Expr, { k: "call" }>, any: boolean, val: (t: Type, g: () => string) => Info): Info {
    const A = e.args[0];
    if (!this.final) { if (A.k === "comp") { this.inferGens(A); this.ty(A.elt); } else this.iter(A); }
    return val(BOOL, () => {
      const L = `'s${++this.labels}`;
      if (A.k !== "comp") { const it = this.iter(A); if (this.shapeType(it.shape).t !== "bool") this.no(`${any ? "any" : "all"}() of non-boolean values`, e.line); return `${this.chain(it)}.${any ? "any" : "all"}(|v| ${it.shape.m === "ref" ? "*v" : "v"})`; }
      const loop = this.loops(A.gens, () => { const c = this.truthy(A.elt); return `if ${any ? c : `!${paren(c)}`} { break ${L} ${any}; }`; });
      return `${L}: { ${loop} ${!any} }`;
    });
  }
  reMatch(rx: Expr, text: Expr, kind: string, val: (t: Type, g: () => string) => Info, flags?: Expr): Info {
    const r = this.regex(rx, flags);
    this.ty(text);
    return val(opt({ t: "match" }), () => `${r.name(kind === "match" ? "start" : kind === "fullmatch" ? "full" : undefined)}.captures(${this.sref(text)})`);
  }
  reSub(rx: Expr, repl: Expr, text: Expr, val: (t: Type, g: () => string) => Info, flags?: Expr, line?: number): Info {
    const r = this.regex(rx, flags);
    if (repl.k !== "str" || /\\/.test(repl.v) || (!this.py && /\$/.test(repl.v))) this.no("regex replacement that is not plain text", line);
    this.ty(text);
    const all = rx.k !== "regex" || rx.flags.includes("g");
    return val(STR, () => `${r.name()}.replace${all ? "_all" : ""}(${this.sref(text)}, regex::NoExpand(${rustStr(repl.v)})).into_owned()`);
  }

  jsCall(e: Extract<Expr, { k: "call" }>, n: string, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val, sv: (s: () => string) => Info, T: (x: Expr) => Type, numT: () => Type): Info | null {
    const a = e.args, A = a[0];
    if (n.startsWith("Math.")) {
      const f = n.slice(5), sp = A as any;
      if ((f === "max" || f === "min") && a.length === 1 && sp.k === "other" && sp.what === "spread") {
        const xs = sp.kids[0] as Expr, t = T(xs), num = t.t === "list" && (t.e.t === "int" || t.e.t === "float");
        if (!num && t.t !== "unk") this.no(`Math.${f}() of ${show(t)}`, e.line);
        return val(FLOAT, () => `${this.place(xs)}.iter().fold(${f === "max" ? "f64::NEG_INFINITY" : "f64::INFINITY"}, |a, b| rt::js_${f}(a, *b${(t as any).e.t === "int" ? " as f64" : ""}))`);
      }
      a.forEach((x) => { if (!["int", "float", "unk"].includes(T(x).t)) this.no(`${n}() of ${show(T(x))}`, e.line); if (T(x).t === "unk") this.into(x, FLOAT); });
      if (MATH1[f]) return val(FLOAT, () => `${paren(this.float(A))}.${MATH1[f]}()`);
      const t = a.length ? numT() : FLOAT;
      switch (f) {
        case "log": return val(FLOAT, () => `${paren(this.float(A))}.ln()`);
        case "abs": return val(t, () => `${paren(this.own(A, t))}.abs()`);
        case "floor": case "ceil": case "trunc": return val(INT, () => t.t === "int" ? this.int(A) : `rt::js_int(${paren(this.float(A))}.${f}())`);
        case "round": return val(INT, () => t.t === "int" ? this.int(A) : `rt::js_int(rt::js_round(${this.float(A)}))`);
        case "sign": return val(FLOAT, () => `rt::js_sign(${this.float(A)})`);
        case "pow": case "atan2": case "hypot": if (a.length === 2) return val(FLOAT, () => `${paren(this.float(A))}.${f === "pow" ? "powf" : f}(${this.float(a[1])})`); break;
        case "imul": return val(INT, () => `(${this.i32(A)}).wrapping_mul(${this.i32(a[1])}) as i64`);
        case "min": case "max":
          if (a.length < 2) this.no(`Math.${f}() with a spread argument`, e.line);
          return val(t, () => a.map((x) => this.own(x, t)).reduce((x, y) => t.t === "int" ? `${/^-?\d+$/.test(x) ? `${x}_i64` : paren(x)}.${f}(${y})` : `rt::js_${f}(${x}, ${y})`));
      }
      this.no(`calls \`${n}\``, e.line);
    }
    switch (n) {
      case "__ceil": case "__floor": { const t = T(A); return val(INT, () => t.t === "int" ? this.int(A) : `${paren(this.float(A))}.${n.slice(2)}() as i64`); }
      case "any": case "all": return this.anyAll(e, n === "any", val);
      case "list": case "Array.from": {
        if (a.length !== 1) break;
        const it = this.iter(A), el = this.shapeType(it.shape);
        return val(list(el), () => `${this.chain(this.iter(A))}${this.ownItem(it.shape, it.root === "&str")}.collect::<Vec<_>>()`);
      }
      case "enumerate": case "range": { const it = this.iter(e); return val(list(this.shapeType(it.shape)), () => `${this.chain(this.iter(e))}${this.ownItem(it.shape, false)}.collect::<Vec<_>>()`); }
      case "Number": { const t = T(A); return val(FLOAT, () => t.t === "str" || t.t === "char" ? `rt::js_number(${this.sref(A)})` : this.float(A)); }
      case "parseFloat": case "Number.parseFloat": T(A); return val(FLOAT, () => `rt::js_parse_float(${this.sref(A)})`);
      case "parseInt": case "Number.parseInt": if (a[1] && !(a[1].k === "num" && a[1].v === "10")) this.no("parseInt() with a radix", e.line); T(A); return val(FLOAT, () => `rt::js_parse_int(${this.sref(A)})`);
      case "String": { const t = T(A); return val(STR, () => t.t === "str" ? this.own(A, STR) : t.t === "float" ? this.disp(A) : `${paren(this.own(A, t))}.to_string()`); }
      case "String.fromCharCode": T(A); return val(CHAR, () => `rt::unit(${paren(this.int(A))} as u16)`);
      case "Boolean": T(A); return val(BOOL, () => this.truthy(A));
      case "Number.isNaN": case "isNaN": T(A); return val(BOOL, () => `${paren(this.float(A))}.is_nan()`);
      case "Number.isFinite": T(A); return val(BOOL, () => `${paren(this.float(A))}.is_finite()`);
      case "Number.isInteger": T(A); return val(BOOL, () => `{ let v: f64 = ${this.float(A)}; v.fract() == 0.0 }`);
      case "Map": if (e.isNew && !A) return flex({ t: "dict", k: UNK, v: UNK, d: "map" }, () => "Dict::default()"); this.no("new Map() with initial entries", e.line); break;
      case "Set": {
        if (!e.isNew) break;
        if (!A) return flex({ t: "set", e: UNK }, () => "Set::default()");
        const it = this.iter(A), el = this.shapeType(it.shape);
        return val({ t: "set", e: el }, () => { this.hashable(el); return `${this.chain(this.iter(A))}${this.ownItem(it.shape, it.root === "&str")}.collect::<Set<_>>()`; });
      }
      case "Float64Array": T(A); if (T(A).t === "list") this.no("typed array copy", e.line); return val(list(FLOAT), () => `vec![0.0_f64; ${T(A).t === "float" ? `rt::at(${paren(this.float(A))}.trunc())` : `${paren(this.int(A))} as usize`}]`);
      case "Object.keys": case "Object.values": case "Object.entries": {
        const it = this.iter(e);
        return val(list(this.shapeType(it.shape)), () => `${this.iter(e).code}${this.ownItem(it.shape, false)}.collect::<Vec<_>>()`);
      }
      case "console.log": {
        if (!this.standalone && !this.tolerant) this.no("prints to stdout (port the computation, keep the printing)", e.line);
        a.forEach((x) => this.ty(x));
        return val(NONE, () => { const { f, args } = this.fmt(a.flatMap((x, i) => [...(i ? [{ s: " " }] : []), ...(x.k === "fstr" ? x.parts : [{ e: x, spec: "" }])])); return `println!("${f}"${args.map((x) => `, ${x}`).join("")})`; });
      }
      case "process.exit": if (this.standalone) return val(NONE, () => `std::process::exit(${A ? `${paren(this.int(A))} as i32` : "0"})`); break;
      case "fs.readFileSync": if (!this.standalone) this.no("file I/O (port the parsing, keep the I/O)", e.line); T(A); return val(STR, () => `rt::read_file(${this.sref(A)})`);
    }
    // new Array(n).fill(x)
    if (e.fn.k === "attr" && e.fn.name === "fill" && e.fn.e.k === "call" && dotted(e.fn.e.fn) === "Array" && a.length === 1) {
      const len = e.fn.e.args[0], t = T(A), lt = T(len);
      if (isShared(t)) this.no("`.fill([])` shares one inner array", e.line);
      return flex(list(t), (w) => `vec![${this.own(A, w.t === "list" ? w.e : t)}; ${lt.t === "float" ? `rt::at(${this.float(len)})` : `${paren(this.int(len))} as usize`}]`);
    }
    return null;
  }

  // ---------------------------------------------------------------- methods
  method(e: Extract<Expr, { k: "call" }>, recv: Expr, m: string, val: (t: Type, g: (w: Type) => string) => Info, flex: typeof val, sv: (s: () => string) => Info): Info | null {
    const a = e.args, A = a[0], t = strip(this.ty(recv)), py = this.py;
    a.forEach((x) => { if (x.k !== "lambda" && x.k !== "regex" && !this.final) this.ty(x); });
    const M = () => this.mutPlace(recv);
    if (t.t === "unk") {
      if (this.final) return null;
      if (["split", "strip", "lower", "upper", "startswith", "splitlines", "toLowerCase", "toUpperCase", "charCodeAt", "trim"].includes(m)) { this.into(recv, STR); return val(UNK, () => ""); }
      if ((m === "append" || m === "push") && A) this.into(recv, list(this.ty(A)));
      return val(UNK, () => "");
    }
    if (t.t === "str" || t.t === "char") {
      const S = () => this.srecv(recv), chars = (f: string) => t.t === "char" ? (c: string) => `${c}.${f}()` : (c: string) => `rt::all_chars(${this.sref(recv)}, char::${f})`;
      const is = (f: string) => val(BOOL, () => chars(f)(paren(t.t === "char" ? this.own(recv, CHAR) : "")));
      const key = `${py ? "" : "js."}${m}`;
      switch (key) {
        case "isalpha": return is("is_alphabetic");
        case "isdigit": case "isdecimal": case "isnumeric": return val(BOOL, () => t.t === "char" ? `${paren(this.own(recv, CHAR))}.is_numeric()` : `rt::all_chars(${this.sref(recv)}, char::is_numeric)`);
        case "isalnum": return is("is_alphanumeric");
        case "isspace": return is("is_whitespace");
        case "isupper": case "islower": return val(BOOL, () => t.t === "char" ? `${paren(this.own(recv, CHAR))}.is_${m === "isupper" ? "upper" : "lower"}case()` : `rt::is_case(${this.sref(recv)}, ${m === "isupper"})`);
        case "lower": case "js.toLowerCase": return val(STR, () => `${S()}.to_lowercase()`);
        case "upper": case "js.toUpperCase": return val(STR, () => `${S()}.to_uppercase()`);
        case "strip": case "lstrip": case "rstrip": case "js.trim": case "js.trimStart": case "js.trimEnd": {
          const side = { strip: "", trim: "", lstrip: "_start", trimStart: "_start", rstrip: "_end", trimEnd: "_end" }[m]!;
          return sv(() => A ? `${S()}.trim${side}_matches(${A.k === "str" ? `[${[...A.v].map(rustChar).join(", ")}]` : `|c| ${this.srecv(A)}.contains(c)`})` : `${S()}.trim${side}()`);
        }
        case "replace":
          if (a.length !== 2) this.no("str.replace() with a count", e.line);
          return val(STR, () => `${S()}.replace(${this.pat(A)}, ${this.sref(a[1])})`);
        case "js.replaceAll": case "js.replace":
          if (A.k === "regex") return this.reSub(A, a[1], recv, val, undefined, e.line);
          if (a[1].k !== "str" || a[1].v.includes("$")) this.no("replace() with a computed replacement", e.line);
          return val(STR, () => `${S()}.replace${m === "replace" ? "n" : ""}(${this.pat(A)}, ${this.sref(a[1])}${m === "replace" ? ", 1" : ""})`);
        case "startswith": case "js.startsWith": case "endswith": case "js.endsWith": {
          const f = m.startsWith("start") ? "starts_with" : "ends_with";
          if (a.length > 1) this.no(`${m}() with an offset`, e.line);
          if (A.k === "tuple") return val(BOOL, () => A.els.map((x) => `${S()}.${f}(${this.pat(x)})`).join(" || "));
          return val(BOOL, () => `${S()}.${f}(${this.pat(A)})`);
        }
        case "js.includes": return val(BOOL, () => `${S()}.contains(${this.pat(A)})`);
        case "find": case "index": if (a.length > 1) this.no("find() with an offset", e.line); return val(INT, () => m === "find" ? `rt::find(${this.sref(recv)}, ${this.sref(A)})` : `{ let i = rt::find(${this.sref(recv)}, ${this.sref(A)}); assert!(i >= 0, "ValueError: substring not found"); i }`);
        case "js.indexOf": if (a.length > 1) this.no("indexOf() with an offset", e.line); return val(INT, () => `rt::js_index_of(${this.sref(recv)}, ${this.sref(A)})`);
        case "count": return val(INT, () => `${S()}.matches(${this.pat(A)}).count() as i64`);
        case "split": case "js.split": {
          if (!py && A?.k === "regex") { const r = this.regex(A); if (r.groups) this.no("split() with groups", e.line); return val(list(STR), () => `${r.name()}.split(${this.sref(recv)}).map(str::to_string).collect::<Vec<_>>()`); }
          if (!py) return val(list(STR), () => A ? `rt::js_split(${this.sref(recv)}, ${this.sref(A)})` : `vec![${this.own(recv, STR)}]`);
          const max = a[1] ?? e.kw.maxsplit;
          return val(list(STR), () => !A ? `${S()}.split_whitespace().map(str::to_string).collect::<Vec<_>>()` : max?.k === "num" && A.k === "str" && A.v ? `${S()}.splitn(${Number(max.v) + 1}, ${this.pat(A)}).map(str::to_string).collect::<Vec<_>>()` : max || !(A.k === "str" && A.v) ? `rt::split(${this.sref(recv)}, ${this.sref(A)}, ${max ? this.int(max) : "-1"})` : `${S()}.split(${this.pat(A)}).map(str::to_string).collect::<Vec<_>>()`);
        }
        case "splitlines": case "readlines": if (m === "readlines") this.no("readlines()", e.line); return val(list(STR), () => `rt::splitlines(${this.sref(recv)})`);
        case "read": return val(STR, () => this.own(recv, STR));
        case "join": {
          if (A.k === "comp" && A.kind === "gen") return this.info({ ...e, args: [{ ...A, kind: "list" }] });
          const at = strip(this.ty(A));
          if (at.t === "unk") return val(STR, () => "");
          if ((at.t !== "list" && at.t !== "set") || !["str", "char", "unk"].includes(at.e.t)) this.no(`join() of ${show(at)}`, e.line);
          return val(STR, () => at.e.t === "char" ? (recv.k === "str" && recv.v === "" ? `${this.place(A)}.iter().collect::<String>()` : `${this.place(A)}.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(${this.sref(recv)})`) : at.t === "set" ? `${this.place(A)}.iter().cloned().collect::<Vec<_>>().join(${this.sref(recv)})` : `${this.place(A)}.join(${this.sref(recv)})`);
        }
        case "zfill": return val(STR, () => `rt::zfill(${this.sref(recv)}, ${this.int(A)})`);
        case "ljust": case "rjust": if (a.length > 1) this.no(`${m}() with a fill character`, e.line); return val(STR, () => `format!("{:${m === "ljust" ? "<" : ">"}w$}", ${this.sref(recv)}, w = rt::count(${this.int(A)}))`);
        case "js.charCodeAt": return val(INT, () => recv.k === "name" && this.chars.has(recv.id) ? `${ident(recv.id)}_ch[${A ? this.idx(A, "0") : "0"}] as i64` : t.t === "char" ? `${paren(this.own(recv, CHAR))} as i64` : `${S()}.encode_utf16().nth(${A ? this.idx(A, "0") : "0"}).expect("RangeError: index out of range") as i64`);
        case "js.charAt": return val(STR, () => recv.k === "name" && this.chars.has(recv.id) ? `${ident(recv.id)}_ch.get(${paren(A ? this.int(A) : "0")} as usize).map(|u| rt::unit(*u).to_string()).unwrap_or_default()` : `rt::js_char_at(${this.sref(recv)}, ${A ? this.int(A) : "0"})`);
        case "js.slice": return this.info({ k: "slice", e: recv, lo: A ?? null, hi: a[1] ?? null, step: null, line: e.line });
        case "js.substring":
          if (a.every((x) => this.nonnegSoon(x)) && (a.length < 2 || (A.k === "num" && (Number(A.v) === 0 || (a[1].k === "num" && Number(A.v) <= Number(a[1].v)))))) return this.info({ k: "slice", e: recv, lo: A ?? null, hi: a[1] ?? null, step: null, line: e.line });
          return val(STR, () => `rt::js_substring(${this.sref(recv)}, ${this.int(A)}, ${a[1] ? this.int(a[1]) : "i64::MAX"})`);
        case "js.padStart": case "js.padEnd": return val(STR, () => `rt::pad(${this.sref(recv)}, ${this.int(A)}, ${a[1] ? this.sref(a[1]) : '" "'}, ${m === "padStart"})`);
        case "js.repeat": return val(STR, () => `${S()}.repeat(${this.ty(A).t === "float" ? `rt::at(${paren(this.float(A))}.trunc())` : `${paren(this.int(A))} as usize`})`);
        case "js.match": {
          if (A.k !== "regex") this.no("match() with a computed regex", e.line);
          const r = this.regex(A);
          if (!A.flags.includes("g")) return val(opt({ t: "match" }), () => `${r.name()}.captures(${this.sref(recv)})`);
          return val(opt(list(STR)), () => `{ let v: Vec<String> = ${r.name()}.find_iter(${this.sref(recv)}).map(|m| m.as_str().to_string()).collect(); if v.is_empty() { None } else { Some(v) } }`);
        }
        case "js.localeCompare": this.no("localeCompare() depends on the system locale; compare with < and > instead", e.line);
      }
      return null;
    }
    if (t.t === "regex") {
      if (py) {
        if (m === "findall") return val(list(STR), () => `${this.iter(e).code}.map(str::to_string).collect::<Vec<_>>()`);
        if (["search", "match", "fullmatch"].includes(m)) return this.reMatch(recv, A, m, val);
        if (m === "sub") return this.reSub(recv, A, a[1], val, undefined, e.line);
        if (m === "split") { const r = this.regex(recv); return val(list(STR), () => `${r.name()}.split(${this.sref(A)}).map(str::to_string).collect::<Vec<_>>()`); }
      } else if (m === "test") {
        const r = this.regex(recv);
        return val(BOOL, () => `${r.name()}.is_match(${this.sref(A)})`);
      }
      return null;
    }
    if (t.t === "match") {
      if (m === "group" && (!A || A.k === "num")) { this.final && this.notes.add("An optional regex group that did not match is an empty string in Rust instead of None."); return { ty: STR, gen: () => "", str: () => `${this.place(recv)}.get(${A ? (A as any).v : 0}).map_or("", |g| g.as_str())` }; }
      if (m === "group" && A.k === "str") return { ty: STR, gen: () => "", str: () => `${this.place(recv)}.name(${rustStr(A.v)}).map_or("", |g| g.as_str())` };
      return null;
    }
    if (t.t === "float" || t.t === "int") {
      if (!py && m === "toFixed") return val(STR, () => `rt::to_fixed(${this.float(recv)}, ${A ? this.int(A) : "0"})`);
      if (!py && m === "toString" && !A) return val(STR, () => `${paren(this.disp(recv))}.to_string()`);
      if (py && m === "is_integer") return val(BOOL, () => `${paren(this.float(recv))}.fract() == 0.0`);
      return null;
    }
    if (t.t === "list") {
      const grow = (x: Type) => { if (!this.final) this.into(recv, { ...t, e: join(t.e, x, e.line) }); };
      const LEN = () => `${this.place(recv)}.len()`;
      if (t.dq) switch (m) {
        case "append": case "appendleft": grow(this.ty(A)); return val(NONE, () => { const v = this.own(A, t.e); return `${M()}.push_${m === "append" ? "back" : "front"}(${v})`; });
        case "pop": case "popleft": return val(t.e, () => `${M()}.pop_${m === "pop" ? "back" : "front"}().expect("IndexError: pop from an empty deque")`);
        case "extend": case "clear": case "count": case "copy": break;
        default: this.no(`deque.${m}()`, e.line);
      }
      switch (`${py ? "" : "js."}${m}`) {
        case "append": case "js.push":
          if (a.length !== 1) this.no("push() with several arguments", e.line);
          grow(this.ty(A));
          return val(NONE, () => { const v = this.own(A, t.e); return `${M()}.push(${v})`; });
        case "extend": { const it = this.iter(A), el = this.shapeType(it.shape); grow(el); return val(NONE, () => { const c = same(el, t.e) ? "" : `.map(|v| ${this.coerce("v", el, t.e)})`; return `${M()}.extend(${this.chain(this.iter(A))}${this.ownItem(it.shape, it.root === "&str")}${c})`; }); }
        case "pop": case "js.pop": case "js.shift": {
          if (A && !(A.k === "num" || (A.k === "un" && A.e.k === "num"))) return val(t.e, () => `{ let i = ${this.idx(A, LEN())}; ${M()}.remove(i) }`);
          if (m === "shift" || (A?.k === "num")) return val(m === "shift" ? opt(t.e) : t.e, () => m === "shift" ? `if ${this.place(recv)}.is_empty() { None } else { Some(${M()}.remove(0)) }` : `${M()}.remove(${(A as any).v})`);
          return val(py ? t.e : opt(t.e), () => `${M()}.pop()${py ? '.expect("IndexError: pop from empty list")' : ""}`);
        }
        case "insert": grow(this.ty(a[1])); return val(NONE, () => `{ let i = rt::bounds(Some(${this.int(A)}), None, ${LEN()}).start; let v = ${this.own(a[1], t.e)}; ${M()}.insert(i, v) }`);
        case "js.unshift": grow(this.ty(A)); return val(NONE, () => `{ let v = ${this.own(A, t.e)}; ${M()}.insert(0, v) }`);
        case "reverse": return val(NONE, () => `${M()}.reverse()`);
        case "clear": return val(NONE, () => `${M()}.clear()`);
        case "copy": return val(t, () => `${this.place(recv)}.to_vec()`);
        case "index": case "js.indexOf": return val(INT, () => `${this.place(recv)}.iter().position(|v| ${t.e.t === "str" ? `v == ${this.sref(A)}` : `*v == ${this.own(A, t.e)}`}).map_or(-1, |i| i as i64)${py ? "" : ""}`.replace(".map_or(-1, |i| i as i64)", py ? '.expect("ValueError: value is not in list") as i64' : ".map_or(-1, |i| i as i64)"));
        case "count": return val(INT, () => `${this.place(recv)}.iter().filter(|v| ${t.e.t === "str" ? `v.as_str() == ${this.sref(A)}` : `**v == ${this.own(A, t.e)}`}).count() as i64`);
        case "js.includes": return this.info({ k: "cmp", op: "in", l: A, r: recv, line: e.line });
        case "sort": {
          const key = e.kw.key ?? null, rev = e.kw.reverse;
          if (rev && rev.k !== "bool") this.no("sort(reverse=<variable>)", e.line);
          if (!this.final && key) this.cmpBy(t.e, key, false, e.line);
          return val(NONE, () => this.sortCall(M(), t.e, key, rev?.k === "bool" && rev.v, e.line));
        }
        case "js.sort": {
          if (!this.final && A?.k === "lambda") { A.params.forEach((p) => this.bindType({ k: "name", id: p }, t.e)); this.ty(A.body); }
          if (!this.final && A?.k === "lambda" && A.body.k === "block") this.ty(A.body);
          return val(t, () => this.info(recv).place ? `{ ${this.jsSort(M(), t.e, A, e.line)}; ${this.place(recv)}.clone() }` : `{ let mut v = ${this.own(recv, t)}; ${this.jsSort("v", t.e, A, e.line)}; v }`);
        }
        case "js.reverse": return val(t, () => this.info(recv).place ? `{ ${M()}.reverse(); ${this.place(recv)}.clone() }` : `{ let mut v = ${this.own(recv, t)}; v.reverse(); v }`);
        case "js.join": { const s = A ? () => this.sref(A) : () => '","'; return val(STR, () => t.e.t === "str" ? `${this.place(recv)}.join(${s()})` : `${this.place(recv)}.iter().map(|v| ${t.e.t === "float" ? "rt::js_num(*v)" : "v.to_string()"}).collect::<Vec<_>>().join(${s()})`); }
        case "js.slice": return this.info({ k: "slice", e: recv, lo: A ?? null, hi: a[1] ?? null, step: null, line: e.line });
        case "js.concat": { const t2 = join(t, this.ty(A), e.line); return val(t2, () => `{ let mut v = ${this.own(recv, t2)}; v.extend(${this.own(A, t2)}); v }`); }
        case "js.fill": grow(this.ty(A)); return val(NONE, () => `${M()}.fill(${this.own(A, t.e)})`);
        case "js.entries": return this.info({ k: "call", fn: { k: "name", id: "#enumerate" }, args: [recv], kw: {} });
      }
      return null;
    }
    if (t.t === "dict") {
      const grow = (k: Type, v: Type) => { if (!this.final) this.into(recv, { ...t, k: join(t.k, k, e.line), v: join(t.v, v, e.line) }); };
      const get = () => `${this.place(recv)}.get(${this.key(A, t.k)})`, cp = isCopy(t.v) ? ".copied()" : ".cloned()";
      switch (m) {
        case "get": {
          if (!this.final) grow(this.ty(A), UNK);
          if (!a[1]) return this.lookup(get, t.v);
          const r = join(t.v, this.ty(a[1]), e.line);
          return flex(r, (w) => { const wt = strip(w).t === "unk" ? r : w; return `${get()}${cp}${same(t.v, wt) ? "" : `.map(|v| ${this.coerce("v", t.v, wt)})`}${zero(a[1]) ? ".unwrap_or_default()" : isCopy(wt) ? `.unwrap_or(${this.own(a[1], wt)})` : `.unwrap_or_else(|| ${this.own(a[1], wt)})`}`; });
        }
        case "has": return val(BOOL, () => `${this.place(recv)}.contains_key(${this.key(A, t.k)})`);
        case "set": grow(this.ty(A), this.ty(a[1])); return val(NONE, () => { this.hashable(t.k); const v = this.own(a[1], t.v); return `${M()}.insert(${this.own(A, t.k)}, ${v})`; });
        case "delete": return val(BOOL, () => `${M()}.shift_remove(${this.key(A, t.k)}).is_some()`);
        case "pop": return val(a[1] ? join(t.v, this.ty(a[1])) : t.v, () => `${M()}.shift_remove(${this.key(A, t.k)})${a[1] ? `.unwrap_or(${this.own(a[1], t.v)})` : '.expect("KeyError: key not found")'}`);
        case "setdefault": grow(this.ty(A), this.ty(a[1])); return val(t.v, () => `${M()}.entry(${this.own(A, t.k)}).or_insert(${this.own(a[1], t.v)}).clone()`);
        case "update": { const d = strip(this.ty(A)); if (d.t !== "dict" || t.d === "counter") this.no("dict.update() argument", e.line); grow(d.k, d.v); return val(NONE, () => `${M()}.extend(${this.own(A, { ...t, d: undefined } as Type)})`); }
        case "copy": return val(t, () => `${this.place(recv)}.clone()`);
        case "clear": return val(NONE, () => `${M()}.clear()`);
        case "most_common": if (t.d !== "counter") return null; return val(list({ t: "tuple", es: [t.k, INT] }), () => `rt::most_common(${this.ref(recv)}, ${A ? `Some(${this.int(A)})` : "None"})`);
        case "items": case "keys": case "values": case "entries": { const it = this.iter(e); return val(list(this.shapeType(it.shape)), () => `${this.iter(e).code}${this.ownItem(it.shape, false)}.collect::<Vec<_>>()`); }
      }
      return null;
    }
    if (t.t === "set") {
      switch (m) {
        case "add": if (!this.final) this.into(recv, { t: "set", e: join(t.e, this.ty(A), e.line) }); return val(NONE, () => { this.hashable(t.e); return `${M()}.insert(${this.own(A, t.e)})`; });
        case "has": return val(BOOL, () => `${this.place(recv)}.contains(${this.key(A, t.e)})`);
        case "discard": case "delete": case "remove": return val(BOOL, () => `${M()}.shift_remove(${this.key(A, t.e)})`);
        case "union": case "intersection": case "difference": return this.info({ k: "bin", op: { union: "|", intersection: "&", difference: "-" }[m]!, l: recv, r: A, line: e.line });
        case "issubset": return val(BOOL, () => `${this.place(recv)}.is_subset(${this.ref(A)})`);
        case "values": case "keys": return this.info({ k: "call", fn: { k: "name", id: "list" }, args: [recv], kw: {} });
      }
    }
    return null;
  }
  nonnegSoon(e: Expr): boolean { return !this.final || this.nonneg(e); }

  // ---------------------------------------------------------------- mutation
  /** Does statement/expression `n` change the container named `x` in place? */
  mutates: Mutates = (n, x) => {
    let hit = false;
    const rooted = (e: Expr) => root(e) === x;
    const copyElem = (e: Expr) => { const t = this.f.env.get(x); return !t || t.t === "str" || isCopy(t) && e.k === "name"; };
    const visit = (e: Expr | Stmt) => {
      if (hit) return;
      if (e.k === "assign") for (const t of e.target.k === "tuple" ? e.target.els : [e.target]) if (t.k !== "name" && rooted(t)) hit = true;
      if (e.k === "aug" && rooted(e.target) && (e.target.k !== "name" || (["list", "set", "dict"].includes(this.f.env.get(x)?.t ?? "")))) hit = true;
      if (e.k === "for" && !isCopy(this.shapeType(this.iter(e.iter).shape)) && rooted(e.iter) && e.target.k === "name" && blockEvent(e.body, e.target.id, this.mutates) === "mut") hit = true;
      if (e.k === "call") {
        if (e.fn.k === "attr" && (this.py ? PY_MUT : JS_MUT).has(e.fn.name) && rooted(e.fn.e) && !copyElem(e.fn.e) && ["list", "dict", "set"].includes(strip(this.ty(e.fn.e)).t)) hit = true;
        const id = this.findFn(e.fn), f = id && this.fns.get(id);
        if (f) f.fn.params.forEach((p, i) => { const a = e.args[i] ?? e.kw[p.name]; if (a && f.mutParams.has(p.name) && rooted(a) && this.info(a).place) hit = true; });
      }
      if (e.k === "index" && rooted(e.e)) { const t = strip(this.ty(e.e)); if (t.t === "dict" && t.d === "default") hit = true; }
    };
    if ("line" in n && (n.k === "for")) { visit(n); return hit; }
    if (["assign", "aug"].includes(n.k)) { visit(n); walk((n as any).target, visit); walk((n as any).value, visit); return hit; }
    walk(n, visit);
    return hit;
  };
  /** Place expression usable for in-place changes. */
  mutPlace(e: Expr): string {
    if (e.k === "name") {
      if (!this.f.env.has(e.id)) this.no(`changes global \`${e.id}\``, e.line);
      const k = this.kinds.get(e.id);
      if (k === "own") this.needMut.add(e.id);
      else if (k !== "mutref") this.no(`changes \`${e.id}\` in place while it is borrowed`, e.line);
      return ident(e.id);
    }
    if (e.k === "attr") return `${this.mutPlace(e.e)}.${ident(e.name)}`;
    if (e.k === "index") {
      const b = strip(this.ty(e.e));
      if (b.t === "list") return `${this.mutPlace(e.e)}[${this.idx(e.i, `${this.place(e.e)}.len()`)}]`;
      if (b.t === "tuple") return `${this.mutPlace(e.e)}.${(e.i as any).v}`;
      if (b.t === "dict") {
        if (b.d === "default") return `${this.slot(e.e, b, e.i)}`;
        return `${this.mutPlace(e.e)}.get_mut(${this.key(e.i, b.k)}).expect("KeyError: key not found")`;
      }
    }
    if (e.k === "call" && e.fn.k === "attr" && e.fn.name === "setdefault" && e.args.length === 2) {
      const t = strip(this.ty(e.fn.e));
      if (t.t === "dict") return `${this.mutPlace(e.fn.e)}.entry(${this.own(e.args[0], t.k)}).or_insert(${this.own(e.args[1], t.v)})`;
    }
    if (!this.info(e).place) return paren(this.raw(e));
    return this.no("in-place change of a computed value", e.line);
  }

  // ---------------------------------------------------------------- statements
  genBlock(b: Stmt[]): string[] { return b.flatMap((s) => this.gen(s)); }

  gen(s: Stmt): string[] {
    this.cur = s;
    const out: string[] = [];
    for (const [n, how] of this.decls.get(s) ?? []) {
      if (how === "let") continue;
      const t = this.f.env.get(n)!;
      this.kinds.set(n, "own"); this.letAt.set(n, s);
      out.push(`let ${this.mk(n)}: ${this.rust(t)}${how === "default" ? " = Default::default()" : ""};`);
      if (how === "default") this.needMut.add(n);
      if (this.multi.has(n)) this.needMut.add(n);
    }
    out.push(...this.stmt(s));
    this.cur = s;
    return out;
  }
  multi = new Set<string>();

  assignTo(target: Expr, code: string, t: Type): string {
    if (target.k === "name") {
      if (!this.multi.has(target.id) && this.letAt.has(target.id)) { /* single deferred initialisation */ } else this.needMut.add(target.id);
      return `${ident(target.id)} = ${code};`;
    }
    if (target.k === "attr") return `${this.mutPlace(target)} = ${code};`;
    if (target.k === "index") {
      const b = strip(this.ty(target.e));
      if (b.t === "dict") { this.hashable(b.k); return `${this.mutPlace(target.e)}.insert(${this.own(target.i, b.k)}, ${code});`; }
      if (b.t === "list") {
        const m = this.mutPlace(target.e), i = this.idx(target.i, `${this.place(target.e)}.len()`);
        const { pre, at } = hoist(`${m}[${i}]`);
        return pre.length ? `{ ${pre.join(" ")} ${at} = ${code}; }` : `${at} = ${code};`;
      }
    }
    return this.no(`assignment to ${target.k} of ${show(t)}`, target.line);
  }

  /** Loops, and the labelled blocks inside them, around the current statement. */
  private nest: { loop: boolean; label?: string }[] = [];
  stmt(s: Stmt): string[] {
    const loop = s.k === "for" || s.k === "while";
    if (!loop && !(s.k === "if" && s.label)) return this.plain(s);
    const at: { loop: boolean; label?: string } = { loop };
    this.nest.push(at);
    const out = this.plain(s);
    this.nest.pop();
    if (at.label) { const i = out.findIndex((l) => /^(for|while|loop)\b/.test(l)); out[i] = `${at.label}: ${out[i]}`; }
    return out;
  }
  plain(s: Stmt): string[] {
    switch (s.k) {
      case "pass": return [];
      case "break": case "continue": {
        // Rust wants a label on a jump that crosses a labelled block
        const up = this.nest.findLast((n) => n.loop);
        if (!s.label && up && !this.nest.at(-1)!.loop) up.label ??= `'outer_${s.line ?? 0}`;
        return [`${s.k}${s.label ? ` ${s.label}` : up && !this.nest.at(-1)!.loop ? ` ${up.label}` : ""};`];
      }
      case "expr": {
        if (s.e.k === "call" && s.e.fn.k === "attr" && !this.py && ["sort", "reverse"].includes(s.e.fn.name) && strip(this.ty(s.e.fn.e)).t === "list" && this.info(s.e.fn.e).place) {
          const el = (strip(this.ty(s.e.fn.e)) as any).e, m = this.mutPlace(s.e.fn.e);
          return [`${s.e.fn.name === "sort" ? this.jsSort(m, el, s.e.args[0], s.line) : `${m}.reverse()`};`];
        }
        // m.set(k, (m.get(k) ?? 0) + x) -> one slot
        if (!this.py && s.e.k === "call" && s.e.fn.k === "attr" && s.e.fn.name === "set" && strip(this.ty(s.e.fn.e)).t === "dict") {
          const r = this.bump(s.e.fn.e, s.e.args[0], s.e.args[1]);
          if (r) return r;
        }
        return [`${this.raw(s.e)};`];
      }
      case "return": {
        const t = this.retStack.length ? this.retStack.at(-1)! : this.f.ret;
        if (!s.e) return [t.t === "opt" ? "return None;" : "return;"];
        if (t.t === "none") return [`${this.raw(s.e)};`, "return;"];
        return [`return ${this.own(s.e, t)};`];
      }
      case "raise": {
        const m = s.msg ? (s.msg.k === "fstr" ? s.msg.parts : s.msg.k === "str" ? [{ s: s.msg.v }] : [{ e: s.msg, spec: "" }]) : [];
        if (this.py && !/^(Value|Key|Index|Type|ZeroDivision|Overflow|Assertion|NotImplemented|Runtime)Error$/.test(s.name)) this.notes.add(`\`${s.name}\` is raised as RuntimeError, with its name in the message.`);
        const { f, args } = this.fmt([{ s: `${s.name}: ` }, ...m]);
        return [`panic!("${f}"${args.map((a) => `, ${a}`).join("")});`];
      }
      case "assign": return this.assign(s);
      case "aug": return this.aug(s);
      case "if": {
        const out = [s.label ? `${s.label}: {` : `if ${this.truthy(s.test)} {`, ...this.genBlock(s.body)];
        if (s.orelse.length) {
          if (s.orelse.length === 1 && s.orelse[0].k === "if" && !s.orelse[0].label && !this.decls.has(s.orelse[0])) { const el = this.gen(s.orelse[0]); return [...out, `} else ${el[0]}`, ...el.slice(1)]; }
          out.push("} else {", ...this.genBlock(s.orelse));
        }
        return [...out, "}"];
      }
      case "while": return [s.test.k === "bool" && s.test.v ? "loop {" : `while ${this.truthy(s.test)} {`, ...this.genBlock(s.body), "}"];
      case "with": {
        this.kinds.set(s.as, "own"); this.letAt.set(s.as, s);
        return ["{", `let ${ident(s.as)} = ${this.openPath(s.e as any)};`, ...this.genBlock(s.body), "}"];
      }
      case "for": return this.forLoop(s);
      case "other": return this.no(s.what, s.line);
    }
  }

  forLoop(s: Extract<Stmt, { k: "for" }>): string[] {
    const it = this.iter(s.iter);
    let code = it.code, shape = it.shape, strs = it.root === "&str";
    const names = targetNames(s.target);
    const src = it.root && it.root !== "&str" ? it.root : "";
    // `for line in f` keeps its newline, as Python's file iterator does
    const fileLoop = s.iter.k === "name" && [...this.ps.keys()].some((p) => p.k === "with" && p.as === (s.iter as any).id);
    if (fileLoop) { code = `${ident((s.iter as any).id)}.split_inclusive('\\n')`; shape = { m: "val", t: STR }; strs = true; }
    if (!fileLoop && names.length === 1 && shape.m === "ref" && !isCopy(shape.t) && s.target.k === "name" && blockEvent(s.body, s.target.id, this.mutates) === "mut" && this.info(s.iter).place) {
      this.kinds.set(s.target.id, "mutref");
      return [`for ${ident(s.target.id)} in ${this.mutPlace(s.iter)}.iter_mut() {`, ...this.genBlock(s.body), "}"];
    }
    if (src && this.f.env.has(src)) {
      const rebound = this.multi.has(src) && reads(s.body, src), mut = blockEvent(s.body, src, this.mutates) === "mut" || s.body.some((b) => event(b, src, this.mutates) === "mut");
      if (mut && s.iter.k === "name") this.no(`\`${src}\` changes while it is being iterated`, s.line);
      if (mut || rebound) {
        const t = strip(this.ty(s.iter));
        if (this.info(s.iter).place && (t.t === "list" || t.t === "set" || t.t === "dict")) { code = `${this.place(s.iter)}.clone().into_iter()`; shape = t.t === "dict" ? (this.py ? this.no(`\`${src}\` changes while it is being iterated`, s.line) : { m: "tup", es: [{ m: "val", t: t.k }, { m: "val", t: t.v }] }) : { m: "val", t: t.e }; }
        else if (t.t !== "str" || mut) code = `${paren(`${this.chain(it)}${this.ownItem(it.shape, strs)}.collect::<Vec<_>>()`)}.into_iter()`, shape = { m: "val", t: this.shapeType(it.shape) }, strs = false;
      }
    }
    const outer = names.filter((n) => this.letAt.has(n) || this.f.fn.params.some((p) => p.name === n)).filter((n) => !this.scopedFor.get(s)?.has(n));
    if (outer.length) {
      // the variable is still read after the loop: assign it instead of shadowing it
      if (s.target.k !== "name" || (shape.m !== "val" && shape.m !== "ref")) this.no("loop variables that are read after the loop", s.line);
      const n = s.target.id, t = this.f.env.get(n)!;
      this.needMut.add(n);
      const conv = strs ? "it.to_string()" : shape.m === "ref" ? (isCopy(shape.t) ? "*it" : "it.clone()") : "it";
      return [`for it in ${code} {`, `${ident(n)} = ${this.coerce(conv, shape.t, t)};`, ...this.genBlock(s.body), "}"];
    }
    // a variable that the body gives a new value has to own the first one as well
    this.rebound = new Set(names.filter((n) => assigns(s.body, n)));
    const b = this.bind(s.target, shape, strs);
    for (const n of names) { this.letAt.set(n, s); if (this.rebound.has(n) || this.mutated.has(n)) this.needMut.add(n); }
    this.rebound = new Set();
    return [`for ${b.pat} in ${code} {`, ...b.pre, ...this.genBlock(s.body), "}"];
  }
  scopedFor = new Map<Stmt, Set<string>>();

  /** `d[k] = d.get(k, 0) + x` -> `*slot += x`. */
  bump(d: Expr, k: Expr, v: Expr): string[] | null {
    const t = strip(this.ty(d));
    if (t.t !== "dict" || v.k !== "bin" || v.op !== "+" || !["int", "float"].includes(t.v.t)) return null;
    let g = v.l;
    if (g.k === "logic" && (g.op === "??" || g.op === "or") && zero(g.r)) g = g.l;
    else if (!(g.k === "call" && g.args[1] && zero(g.args[1]))) return null;
    const same1 = (g.k === "index" && eqExpr(g.e, d) && eqExpr(g.i, k)) || (g.k === "call" && g.fn.k === "attr" && g.fn.name === "get" && eqExpr(g.fn.e, d) && eqExpr(g.args[0], k));
    if (!same1) return null;
    this.hashable(t.k);
    const x = this.own(v.r, t.v);
    return reads(v.r, root(d)) ? [`{ let v = ${x}; *${this.slot(d, t, k)} += v; }`] : [`*${this.slot(d, t, k)} += ${x};`];
  }

  assign(s: Extract<Stmt, { k: "assign" }>): string[] {
    const { target, value } = s;
    if (value.k === "other") return []; // `let x: T;`
    const d = this.decls.get(s);
    const isLet = (n: string) => d?.get(n) === "let";
    if (target.k === "name") {
      const n = target.id, t = this.f.env.get(n)!;
      if (n === "_") return [`let _ = ${this.raw(value)};`];
      const shared = isShared(t) && this.info(value).place;
      if (shared && this.mutated.has(n) && after(this.ps, s, n, this.mutates) === "mut") {
        const r = root(value);
        if (this.f.fn.params.some((p) => p.name === r) || after(this.ps, s, r) === "read") this.no(`\`${n}\` and \`${r}\` name the same object and it is changed in place`, s.line);
      }
      if (!isLet(n)) {
        // reuse the allocation when copying one row over another
        if (value.k === "name" && !isCopy(t) && same(this.ty(value), t) && t.t === "list" && after(this.ps, s, value.id) === "read") { this.aliasCheck(value, t); this.needMut.add(n); return [`${ident(n)}.clone_from(${this.kinds.get(value.id) === "own" ? "&" : "&"}${ident(value.id)});`, ...this.post(n)]; }
        return [this.assignTo(target, this.own(value, t), t), ...this.post(n)];
      }
      // a read-only view of a container that never changes can stay borrowed
      const r = root(value), borrow = this.info(value).place && !isCopy(t) && same(this.ty(value), t) && !this.multi.has(n) && !this.mutated.has(n) && r && this.f.env.has(r) && !this.mutated.has(r) && !this.multi.has(r) && !this.closure && value.k !== "name" && !this.usesDefault(value);
      const code = borrow ? `&${this.raw(value)}` : this.own(value, t);
      this.kinds.set(n, borrow ? "ref" : "own"); this.letAt.set(n, s);
      if (this.multi.has(n)) this.needMut.add(n);
      const note = !borrow && /^(Vec::new|Dict::default|Set::default|None|String::new|vec!\[\]|Some|if |\{|\()/.test(code) && !["String::new()"].includes(code) ? `: ${this.rust(t)}` : "";
      return [`let ${this.mk(n)}${note} = ${code};`, ...this.post(n)];
    }
    if (target.k === "tuple") {
      const names = target.els;
      // swap of two rows / two elements
      if (value.k === "tuple" && names.length === 2 && names.every((x) => x.k === "name") && value.els.every((x) => x.k === "name") && (names[0] as any).id === (value.els[1] as any).id && (names[1] as any).id === (value.els[0] as any).id && !names.some((x: any) => isLet(x.id)) && names.every((x: any) => this.kinds.get(x.id) === "own")) {
        names.forEach((x: any) => this.needMut.add(x.id));
        return [`std::mem::swap(&mut ${ident((names[0] as any).id)}, &mut ${ident((names[1] as any).id)});`];
      }
      const ts = names.map((x) => this.ty(x)), vt = strip(this.ty(value));
      const letAll = names.every((x) => x.k === "name" && (isLet(x.id) || x.id === "_"));
      let pre: string[] = [], code: string;
      if (value.k === "tuple" || (value.k === "list" && vt.t === "list")) code = `(${(value as any).els.map((x: Expr, i: number) => this.own(x, ts[i])).join(", ")})`;
      else if (vt.t === "tuple") code = this.own(value, { t: "tuple", es: ts });
      else if (vt.t === "list") {
  // JavaScript ignores extra values; a missing one is undefined, which only an optional variable can hold
        const need = this.py ? names.length : ts.reduce((n, t, i) => t.t === "opt" ? n : i + 1, 0);
        pre = [`let parts = ${this.own(value)};`, ...(need || this.py ? [`assert!(parts.len() ${this.py ? "==" : ">="} ${need}, "ValueError: expected ${need} values to unpack");`] : [])];
        code = `(${names.map((_, i) => ts[i].t === "opt" && !this.py ? `parts.get(${i}).cloned()${vt.e.t === "opt" ? ".flatten()" : ""}` : this.coerce(isCopy(vt.e) ? `parts[${i}]` : `parts[${i}].clone()`, vt.e, ts[i])).join(", ")})`;
      } else return this.no(`cannot unpack ${show(vt)}`, s.line);
      if (letAll) {
        names.forEach((x: any) => { if (x.id === "_") return; this.kinds.set(x.id, "own"); this.letAt.set(x.id, s); if (this.multi.has(x.id)) this.needMut.add(x.id); });
        return [...pre, `let (${names.map((x: any) => x.id === "_" ? "_" : this.mk(x.id)).join(", ")}) = ${code};`, ...names.flatMap((x: any) => this.post(x.id))];
      }
      const tmp = names.map((_, i) => `t${i}`), out = [...pre, `let (${tmp.join(", ")}) = ${code};`];
      names.forEach((x, i) => {
        if (x.k === "name" && isLet(x.id)) { this.kinds.set(x.id, "own"); this.letAt.set(x.id, s); if (this.multi.has(x.id)) this.needMut.add(x.id); out.push(`let ${this.mk(x.id)} = t${i};`); }
        else out.push(this.assignTo(x, `t${i}`, ts[i]));
        if (x.k === "name") out.push(...this.post(x.id));
      });
      return out.some((l) => /^let \w|^let \u0001/.test(l) && l.includes("= t")) ? out : ["{", ...out, "}"];
    }
    if (target.k === "slice") {
      const t = this.ty(target.e), o = (x: Expr | null) => x ? `Some(${this.int(x)})` : "None";
      if (t.t !== "list" || target.step) this.no("assigning to this kind of slice", s.line);
      return ["{", `let v = ${this.own(value, t)};`, `let at__ = rt::bounds(${o(target.lo)}, ${o(target.hi)}, ${this.place(target.e)}.len());`, `${this.mutPlace(target.e)}.splice(at__, v);`, "}"];
    }
    if (target.k === "index") { const r = this.bump(target.e, target.i, value); if (r) return r; }
    const t = target.k === "index" ? this.elemType(target) : this.ty(target);
    const code = this.own(value, t), r = root(target);
    if (reads(value, r) && !isCopy(t)) return ["{", `let v = ${code};`, this.assignTo(target, "v", t), "}"];
    return [this.assignTo(target, code, t)];
  }
  usesDefault(e: Expr): boolean { let hit = false; walk(e, (x) => { if (x.k === "index") { const t = strip(this.ty(x.e)); if (t.t === "dict" && t.d) hit = true; } }); return hit; }
  elemType(t: Extract<Expr, { k: "index" }>): Type { const b = strip(this.ty(t.e)); return b.t === "dict" ? b.v : b.t === "list" ? b.e : this.ty(t); }
  /** Refresh the char view after (re)binding an indexed string. */
  post(n: string): string[] { return this.chars.has(n) ? [this.shadow(n)] : []; }

  aug(s: Extract<Stmt, { k: "aug" }>): string[] {
    const { target, op, value } = s, t = target.k === "index" ? this.elemType(target) : strip(this.ty(target)), v = strip(this.ty(value));
    if (target.k === "name") this.needMut.add(target.id);
    if (t.t === "str" && op === "+" && target.k === "name") {
      if (v.t === "char") return [`${ident(target.id)}.push(${this.own(value, CHAR)});`];
      if (this.py && value.k === "call" && value.fn.k === "attr" && ["lower", "upper"].includes(value.fn.name) && this.ty(value.fn.e).t === "char") return [`${ident(target.id)}.extend(${paren(this.own(value.fn.e, CHAR))}.to_${value.fn.name}case());`];
      if (isCharLit(value)) return [`${ident(target.id)}.push(${rustChar(value.v)});`];
      if (v.t === "str") return reads(value, target.id) ? [`{ let v = ${this.own(value, STR)}; ${ident(target.id)}.push_str(&v); }`] : [`${ident(target.id)}.push_str(${this.sref(value)});`];
    }
    if (t.t === "list" && op === "+" && this.py) return this.stmt({ k: "expr", e: { k: "call", fn: { k: "attr", e: target, name: "extend" }, args: [value], kw: {} }, line: s.line });
    if (t.t === "set" && op === "|" && this.py) return [`${this.mutPlace(target)}.extend(${this.own(value, t)});`];
    const plain = (t.t === "float" && ["+", "-", "*"].includes(op)) || (t.t === "float" && op === "/" && (!this.py || (value.k === "num" && Number(value.v) !== 0))) || (t.t === "int" && (op === "+" || op === "-" || (op === "*" && this.py) || (this.py && ["&", "|", "^"].includes(op))));
    const vt = v.t === "bool" ? null : t;
    const rhs = () => vt ? this.own(value, t) : `${paren(this.own(value))} as i64`;
    if (target.k === "index") {
      const b = strip(this.ty(target.e));
      if (b.t === "dict" && plain) {
        const x = rhs(), safe = reads(value, root(target)) ? [`let v = ${x};`, "v"] : [null, x];
        const slot = b.d === "default" || b.d === "counter" ? `*${this.slot(target.e, b, target.i)}` : `*${this.mutPlace(target)}`;
        return safe[0] ? ["{", safe[0], `${slot} ${op}= ${safe[1]};`, "}"] : [`${slot} ${op}= ${safe[1]};`];
      }
      if (b.t === "dict" && t.t === "str" && op === "+") return ["{", `let v = ${this.own(value, STR)};`, `${b.d ? this.slot(target.e, b, target.i) : this.mutPlace(target)}.push_str(&v);`, "}"];
      if (b.t === "list" && plain) {
        const m = this.mutPlace(target.e), i = this.idx(target.i, `${this.place(target.e)}.len()`), x = rhs();
        const { pre, at } = hoist(`${m}[${i}]`);
        return pre.length ? ["{", ...pre, `${at} ${op}= ${x};`, "}"] : [`${at} ${op}= ${x};`];
      }
    }
    if (plain) return [`${target.k === "name" ? ident(target.id) : this.mutPlace(target)} ${op}= ${rhs()};`];
    return this.assign({ k: "assign", target, value: { k: "bin", op, l: target, r: value, line: s.line }, line: s.line });
  }

  // ---------------------------------------------------------------- functions
  rust(t: Type): string {
    switch (t.t) {
      case "int": return "i64"; case "float": return "f64"; case "bool": return "bool"; case "str": return "String"; case "char": return "char"; case "none": return "()";
      case "list": return `${t.dq ? "std::collections::VecDeque" : "Vec"}<${this.rust(t.e)}>`;
      case "set": this.hashable(t.e); return `Set<${this.rust(t.e)}>`;
      case "dict": this.hashable(t.k); return `Dict<${this.rust(t.k)}, ${this.rust(t.v)}>`;
      case "tuple": return `(${t.es.map((x) => this.rust(x)).join(", ")}${t.es.length === 1 ? "," : ""})`;
      case "opt": return `Option<${this.rust(t.e)}>`;
      case "rec": return t.name;
      case "match": return "regex::Captures<'_>";
    }
    return this.no(`${show(t)} has no Rust type`);
  }
  paramType(t: Type, mut: boolean): string {
    if (isCopy(t)) return this.rust(t);
    if (mut) return `&mut ${this.rust(t)}`;
    return t.t === "str" ? "&str" : t.t === "list" ? `&[${this.rust(t.e)}]` : `&${this.rust(t)}`;
  }

  /** Decide where each local is declared, which ones are rebound, and which strings need a char view. */
  plan(f: F): void {
    const body = f.fn.body, params = new Set(f.fn.params.map((p) => p.name));
    this.ps = parents(body); this.decls.clear(); this.multi.clear(); this.scopedFor.clear();
    const sites = new Map<string, { s: Stmt; owner: Stmt | null }[]>(), binds = new Map<string, number>(), compNames = new Set<string>();
    const chain = (s: Stmt): Stmt[] => { const out: Stmt[] = []; for (let c: Stmt | null = s; c; c = this.ps.get(c)!.up) out.unshift(c); return out; };
    const exprNames = (e: Expr, s: Stmt) => {
      if (e.k === "name") { if (!sites.has(e.id)) sites.set(e.id, []); sites.get(e.id)!.push({ s, owner: null }); }
      if (e.k === "comp") e.gens.forEach((g) => targetNames(g.target).forEach((n) => compNames.add(n)));
      if (e.k === "lambda") e.params.forEach((n) => compNames.add(n));
      if (e.k === "reduce") { compNames.add(e.acc); targetNames(e.item).forEach((n) => compNames.add(n)); }
      if (e.k === "block") return; // its statements are visited through ps
      const c = (this as any).kids(e) as Expr[];
      c.forEach((x) => exprNames(x, s));
    };
    for (const s of this.ps.keys()) {
      const own: Expr[] = s.k === "if" || s.k === "while" ? [s.test] : s.k === "for" ? [s.iter] : s.k === "assign" || s.k === "aug" ? [s.target, s.value] : s.k === "expr" ? [s.e] : s.k === "with" ? [s.e] : s.k === "return" ? (s.e ? [s.e] : []) : s.k === "raise" ? (s.msg ? [s.msg] : []) : [];
      own.forEach((e) => exprNames(e, s));
      const bound = s.k === "assign" ? (s.value.k === "other" ? [] : targetNames(s.target)) : s.k === "aug" ? targetNames(s.target) : [];
      bound.forEach((n) => binds.set(n, (binds.get(n) ?? 0) + 1));
      if (s.k === "with") compNames.add(s.as);
      if (s.k === "for") for (const n of targetNames(s.target)) {
        if (after(this.ps, s, n) !== "read" && !params.has(n)) { if (!this.scopedFor.has(s)) this.scopedFor.set(s, new Set()); this.scopedFor.get(s)!.add(n); }
        else { if (!sites.has(n)) sites.set(n, []); sites.get(n)!.push({ s, owner: null }); binds.set(n, (binds.get(n) ?? 0) + 2); }
      }
    }
    for (const [n, list0] of sites) {
      if (!f.env.has(n) || compNames.has(n)) continue;
      const sitesN = list0.filter(({ s }) => !chain(s).some((c) => c !== s || c.k === "for" ? this.scopedFor.get(c)?.has(n) : false));
      const isParam = params.has(n);
      const inLoop = list0.some(({ s }) => (s.k === "assign" || s.k === "aug") && targetNames(s.target).includes(n) && chain(s).some((c) => this.scopedFor.get(c)?.has(n)));
      if (inLoop) this.multi.add(n);
      if (!sitesN.length) continue;
      const nb = binds.get(n) ?? 0;
      if (isParam) {
        if (!nb) continue;
        // shadow a parameter at its first unconditional top-level reassignment, otherwise own it from the start
        const i = body.findIndex((s) => s.k === "assign" && targetNames(s.target).includes(n));
        const first = i >= 0 && !body.slice(0, i).some((s) => { let hit = false; walk(s, (x) => { if ((x.k === "assign" || x.k === "aug") && targetNames(x.target).includes(n)) hit = true; if (x.k === "for" && targetNames(x.target).includes(n)) hit = true; }); return hit; });
        if (first) { this.declare(body[i], n, "let"); if (nb > 1) this.multi.add(n); }
        else { this.ownedParams.add(n); this.multi.add(n); }
        continue;
      }
      const chains = sitesN.map(({ s }) => chain(s));
      let depth = 0;
      while (chains.every((c) => c.length > depth + 1 && c[depth] === chains[0][depth])) depth++;
      // `depth` is the first level where the occurrences differ (or are direct statements)
      const level = chains.map((c) => c[depth]);
      const blockOf = new Set(level.map((s) => this.ps.get(s)!.block));
      const back = blockOf.size > 1; // e.g. if-branch and else-branch: declare before the parent
      const firstStmt = back ? chains[0][depth - 1] : level.reduce((x, y) => this.ps.get(x)!.idx <= this.ps.get(y)!.idx ? x : y);
      if (nb > 1) this.multi.add(n);
      const plainLet = firstStmt.k === "assign" && targetNames(firstStmt.target).includes(n) && !reads(firstStmt.value, n);
      if (plainLet) { this.declare(firstStmt, n, "let"); continue; }
      if (event(firstStmt, n) === "rebind" && firstStmt.k === "if") { if (this.multi.has(n) && this.deferOnce(firstStmt, n, nb)) this.multi.delete(n); this.declare(firstStmt, n, "defer"); continue; }
      const up = chain(firstStmt).find((c) => c.k === "for" || c.k === "while") ?? firstStmt;
      this.multi.add(n);
      this.declare(up, n, "default");
    }
    const indexed = new Set<string>(), strong = (e: Expr) => e.k === "name" && f.env.get(e.id)?.t === "str";
    const inExpr = (e: Expr | Stmt) => {
      if ((e.k === "index" || e.k === "slice") && strong(e.e)) indexed.add((e.e as any).id);
      if (!this.py && e.k === "call" && e.fn.k === "attr" && ["charCodeAt", "charAt", "slice", "substring"].includes(e.fn.name) && strong(e.fn.e)) indexed.add((e.fn.e as any).id);
      if (!this.py && e.k === "attr" && e.name === "length" && strong(e.e)) indexed.add((e.e as any).id);
    };
    walk(body, inExpr);
    this.chars = new Set([...indexed].filter((n) => !this.multi.has(n) && !this.ownedParams.has(n) && !(params.has(n) && (binds.get(n) ?? 0) > 0)));
  }
  /** True when every binding of `n` is one of the branches of a deferred `let`. */
  deferOnce(s: Stmt, n: string, total: number): boolean {
    let c = 0;
    const count = (b: Stmt[]) => b.forEach((x) => { if (x.k === "assign" && targetNames(x.target).includes(n)) c++; if (x.k === "if") { count(x.body); count(x.orelse); } });
    if (s.k === "if") { count(s.body); count(s.orelse); }
    const once = (b: Stmt[]): boolean => b.filter((x) => event(x, n) === "rebind").length <= 1;
    return c === total && s.k === "if" && once(s.body) && once(s.orelse);
  }
  kids(e: Expr): Expr[] {
    const out: Expr[] = [];
    for (const [k, v] of Object.entries(e)) {
      if (k === "body" && Array.isArray(v)) continue;
      if (Array.isArray(v)) v.forEach((x: any) => { if (x?.k) out.push(x); else if (x?.e?.k) out.push(x.e); else if (x?.iter) out.push(x.iter, x.target, ...x.ifs); });
      else if (v && typeof v === "object") { if ((v as any).k) out.push(v as Expr); else if (k === "kw") out.push(...Object.values(v as any) as Expr[]); }
    }
    return out;
  }
  ownedParams = new Set<string>();
  declare(s: Stmt, n: string, how: "let" | "defer" | "default"): void { if (!this.decls.has(s)) this.decls.set(s, new Map()); this.decls.get(s)!.set(n, how); }

  genFn(f: F): string {
    const { fn } = f;
    this.kinds.clear(); this.needMut.clear(); this.nn.clear(); this.mutated.clear(); this.letAt.clear(); this.ownedParams.clear();
    this.inExprLoop = 0;
    this.plan(f);
    for (const n of f.env.keys()) if (!isCopy(f.env.get(n)!) && [...this.ps.keys()].some((s) => event(s, n, this.mutates) === "mut")) this.mutated.add(n);
    // greatest fixpoint: integer locals that can never go negative
    const params = new Set(fn.params.map((p) => p.name));
    for (const [n, t] of f.env) if (t.t === "int" && !params.has(n)) this.nn.add(n);
    const check = (n: string, ok: boolean) => { if (!ok && this.nn.delete(n)) again = true; };
    let again = true;
    const range = (it: Expr): boolean => {
      if (it.k !== "call") return false;
      const n = this.lib(it.fn), a = it.args;
      if (n !== "range") return n === "enumerate";
      if (a.length < 2) return true;
      const st = a[2], down = st && st.k === "un" && st.op === "-";
      if (down) return this.nonneg(a[1]) || (a[1].k === "un" && a[1].op === "-" && a[1].e.k === "num" && a[1].e.v === "1") || (a[1].k === "bin" && a[1].op === "-" && a[1].r.k === "num" && a[1].r.v === "1" && this.nonneg(a[1].l));
      return (!st || this.nonneg(st)) && this.nonneg(a[0]);
    };
    const bindNN = (t: Expr, it: Expr) => {
      if (t.k === "name") check(t.id, it.k === "call" && this.lib(it.fn) === "range" && range(it));
      else if (t.k === "tuple" && it.k === "call" && this.lib(it.fn) === "enumerate") { if (t.els[0].k === "name") check(t.els[0].id, !it.args[1] || this.nonneg(it.args[1])); if (t.els[1]) bindNN(t.els[1], it.args[0]); }
      else targetNames(t).forEach((n) => check(n, false));
    };
    this.low.clear();
    const lows = (t: Expr, it: Expr) => {
      if (it.k !== "call") return;
      const n = this.lib(it.fn), a = it.args, at = n === "range" && a.length > 1 && (!a[2] || a[2].k === "num") ? a[0] : n === "enumerate" ? a[1] : undefined, v = n === "enumerate" && t.k === "tuple" ? t.els[0] : t;
      if (at?.k === "num" && v.k === "name" && !this.multi.has(v.id)) this.low.set(v.id, Math.min(Number(at.v), this.low.get(v.id) ?? Infinity));
      else targetNames(t).forEach((x) => this.low.set(x, 0));
    };
    walk(fn.body, (s: any) => { if (s.k === "for") lows(s.target, s.iter); if (s.k === "comp") s.gens.forEach((g: any) => lows(g.target, g.iter)); });
    while (again) {
      again = false;
      walk(fn.body, (s: any) => {
        if (s.k === "assign") { if (s.target.k === "name") check(s.target.id, s.value.k !== "other" && this.nonneg(s.value)); else if (s.target.k === "tuple" && s.value.k === "tuple") s.target.els.forEach((x: Expr, i: number) => { if (x.k === "name") check(x.id, this.nonneg(s.value.els[i])); }); else targetNames(s.target).forEach((n) => check(n, false)); }
        if (s.k === "aug" && s.target.k === "name") check(s.target.id, this.nonneg({ k: "bin", op: s.op, l: s.target, r: s.value }));
        if (s.k === "for") bindNN(s.target, s.iter);
        if (s.k === "comp") s.gens.forEach((g: any) => bindNN(g.target, g.iter));
        if (s.k === "reduce") { check(s.acc, false); targetNames(s.item).forEach((n) => check(n, false)); }
        if (s.k === "lambda") s.params.forEach((n: string) => check(n, false));
      });
    }

    const head: string[] = [], sig = fn.params.map((p) => {
      const t = f.env.get(p.name)!, mut = f.mutParams.has(p.name);
      if (isCopy(t)) { this.kinds.set(p.name, "own"); this.letAt.set(p.name, fn.body[0]); return `${this.mk(p.name)}: ${this.rust(t)}`; }
      if (mut && this.ownedParams.has(p.name)) this.no(`parameter \`${p.name}\` is both changed in place and reassigned`, fn.line);
      this.kinds.set(p.name, mut ? "mutref" : t.t === "str" || t.t === "list" ? "slice" : "ref");
      if (this.ownedParams.has(p.name)) { head.push(`let mut ${ident(p.name)} = ${ident(p.name)}.${t.t === "str" ? "to_string" : t.t === "list" ? "to_vec" : "clone"}();`); this.kinds.set(p.name, "own"); }
      if (this.chars.has(p.name)) head.push(this.shadow(p.name));
      return `${ident(p.name)}: ${this.paramType(t, mut)}`;
    });
    for (const p of fn.params) if (isCopy(f.env.get(p.name)!) && this.ownedParams.has(p.name)) this.needMut.add(p.name);
    const body = this.genBlock(fn.body);
    if (f.ret.t === "opt" && !diverges(fn.body)) body.push("None");
    else if (body.length && /^return [^]*;$/.test(body.at(-1)!)) body.push(body.pop()!.slice(7, -1));
    const ret = f.ret.t === "none" ? "" : ` -> ${this.rust(f.ret)}`;
    const code = [`pub fn ${snake(fn.name === MAIN ? "run_main" : fn.name)}(${sig.join(", ")})${ret} {`, ...head, ...body, "}"].join("\n");
    return indent(code.replace(/\u0001([^\u0002]*)\u0002/g, (_, n) => this.needMut.has(n) ? "mut " : ""));
  }

  // ---------------------------------------------------------------- output
  emit(cands: Map<string, F>): Transpiled {
    const modules = new Map<string, string>();
    const ported: PortedFn[] = [];
    const byMod = new Map<string, F[]>();
    for (const f of cands.values()) { const m = f.mod.rust; if (!byMod.has(m)) byMod.set(m, []); byMod.get(m)!.push(f); }
    const usedConsts = new Map<string, string[]>();
    // a constant can need another one, so look again until nothing new turns up
    let emitted = [...this.code.values()].join("\n");
    const left = new Map(this.consts);
    for (let found = true; found;) {
      found = false;
      for (const [key, t] of left) {
        const [file, n] = key.split("::"), mod = this.mods.find((m) => m.file === file)!;
        const c = snake(n).toUpperCase();
        if (t.t === "regex" || !new RegExp(`\\b${c}\\b`).test(emitted)) continue;
        left.delete(key); found = true;
        this.enter({ id: key, mod, fn: { params: [], body: [] } as any, env: new Map(), ret: UNK, mutParams: new Set(), annotated: new Set(), files: new Set() });
        this.kinds.clear(); this.nn.clear(); this.mutated.clear(); this.ps = new Map();
        const v = mod.consts.find((x) => x.target.k === "name" && x.target.id === n)!.value;
        const code = v.k === "str" ? `pub const ${c}: &str = ${rustStr(v.v)};`
          : isConst(v) ? `pub const ${c}: ${this.rust(t)} = ${this.own(v, t)};`
          : `pub static ${c}: std::sync::LazyLock<${this.rust(t)}> = std::sync::LazyLock::new(|| ${this.own(v, t)});`;
        emitted += `\n${code}`;
        if (!usedConsts.has(mod.rust)) usedConsts.set(mod.rust, []);
        usedConsts.get(mod.rust)!.push(code);
      }
    }
    for (const m of new Set([...byMod.keys(), ...usedConsts.keys()])) {
      const fs = byMod.get(m) ?? [], src = fs[0]?.mod.file ?? m;
      const body = [
        ...(usedConsts.get(m) ?? []),
        ...[...(this.statics.get(m) ?? [])].map(([p, n]) => `static ${n}: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(${rawStr(p)}).unwrap());`),
        ...fs.map((f) => `/// Port of \`${f.fn.name}\` (${f.mod.file}:${f.fn.line}).\n${this.code.get(f.id)}`),
      ].join("\n\n");
      const uses = [/\bDict\b/.test(body) && "Dict", /\bSet\b/.test(body) && "Set"].filter(Boolean);
      const lines = [`//! Ported from \`${src}\` by RUSTEEZ.`, "#![forbid(unsafe_code)]"];
      if (/\brt::/.test(body)) lines.push("use crate::rt;");
      if (uses.length) lines.push(`use crate::rt::{${uses.join(", ")}};`);
      if ([...this.records.keys()].some((r) => new RegExp(`\\b${r}\\b`).test(body))) lines.push("use crate::records::*;");
      modules.set(m, `${lines.join("\n")}\n\n${body}\n`);
    }
    for (const f of cands.values()) ported.push({ id: f.id, file: f.mod.file, name: f.fn.name, rustName: snake(f.fn.name === MAIN ? "run_main" : f.fn.name), mod: f.mod.rust, params: f.fn.params.map((p) => ({ name: p.name, type: f.env.get(p.name)! })), ret: f.ret, mutates: [...f.mutParams], line: f.fn.line, endLine: f.fn.endLine });
    const text = [...modules.values()].join("\n"), used = new Set<string>();
    const use = (n: string) => { if (used.has(n)) return; used.add(n); this.records.get(n)!.fields.forEach((x) => walkT(x.type, (t) => { if (t.t === "rec") use(t.name); })); };
    for (const n of this.records.keys()) if (new RegExp(`\\b${n}\\b`).test(text)) use(n);
    const records = [...used].map((n): RecordDef => ({ name: n, fields: this.records.get(n)!.fields.map((x) => ({ name: x.name, ann: x.type })) }));
    return { ported, failed: this.failed, modules, records, usesRegex: this.usesRegex, notes: [...this.notes] };
  }
}

export function walkT(t: Type, f: (t: Type) => void): void {
  f(t);
  if (t.t === "list" || t.t === "set" || t.t === "opt") walkT(t.e, f);
  if (t.t === "dict") { walkT(t.k, f); walkT(t.v, f); }
  if (t.t === "tuple") t.es.forEach((x) => walkT(x, f));
}
const rawStr = (s: string): string => { let h = ""; while (s.includes(`"${h}`)) h += "#"; return `r${h}"${s}"${h}`; };
/** Brace indentation, good enough to read when rustfmt is not installed. */
export function indent(code: string): string {
  let d = 0;
  return code.split("\n").map((l) => {
    const t = l.trim();
    if (/^[})]/.test(t)) d = Math.max(0, d - 1);
    const out = "    ".repeat(d) + t;
    if (/[{]$/.test(t)) d++;
    return t ? out : "";
  }).join("\n");
}
