// Small conservative dataflow over IR blocks: what happens to a variable after a statement?
import { children, walk, type Expr, type Stmt } from "./ir.ts";

export const reads = (n: Expr | Stmt | Stmt[] | null, x: string): boolean => {
  let hit = false;
  if (n) walk(n, (e) => { if (e.k === "name" && e.id === x) hit = true; });
  return hit;
};
const targetNames = (t: Expr): string[] => t.k === "name" ? [t.id] : t.k === "tuple" ? t.els.flatMap(targetNames) : [];
export { targetNames };
export const isJump = (s: Stmt | undefined): boolean => !!s && (s.k === "return" || s.k === "raise" || s.k === "break" || s.k === "continue");

/** True when control cannot reach the end of the block. */
export function diverges(b: Stmt[]): boolean {
  const s = b.at(-1);
  if (!s) return false;
  if (s.k === "return" || s.k === "raise") return true;
  if (s.k === "if") return diverges(s.body) && diverges(s.orelse);
  if (s.k === "while" && s.test.k === "bool" && s.test.v) return !hasBreak(s.body);
  return s.k === "with" && diverges(s.body);
}
function hasBreak(b: Stmt[]): boolean {
  return b.some((s) => s.k === "break" || (s.k === "if" && (hasBreak(s.body) || hasBreak(s.orelse))) || (s.k === "with" && hasBreak(s.body)) || s.k === "other");
}

export type Event = "read" | "rebind" | "mut" | null;
export type Mutates = (s: Stmt | Expr, x: string) => boolean;

/** First thing statement `s` does to `x`. With `mut`, plain reads are ignored and only in-place changes count. */
export function event(s: Stmt, x: string, mut?: Mutates): Event {
  const hit = (n: Expr | null): Event => !n ? null : mut ? (mut(n, x) ? "mut" : null) : reads(n, x) ? "read" : null;
  switch (s.k) {
    case "assign": {
      const v = hit(s.value);
      if (v) return v;
      if (targetNames(s.target).includes(x)) return "rebind";
      return mut ? (mut(s, x) ? "mut" : null) : hit(s.target);
    }
    case "aug": return mut ? (mut(s, x) ? "mut" : null) : hit(s.value) ?? hit(s.target);
    case "if": {
      const t = hit(s.test);
      if (t) return t;
      const a = blockEvent(s.body, x, mut), b = blockEvent(s.orelse, x, mut);
      if (a === "read" || b === "read") return "read";
      if (a === "mut" || b === "mut") return "mut";
      const endA = a === "rebind" || diverges(s.body), endB = b === "rebind" || diverges(s.orelse);
      return endA && endB ? "rebind" : null;
    }
    case "for": {
      const t = hit(s.iter) ?? (mut?.(s, x) ? "mut" : null);
      if (t) return t;
      if (targetNames(s.target).includes(x)) return null;
      const b = blockEvent(s.body, x, mut);
      return b === "rebind" ? (mut ? null : reads(s.body, x) ? "read" : null) : b;
    }
    case "while": {
      const t = hit(s.test);
      if (t) return t;
      const b = blockEvent(s.body, x, mut);
      return b === "rebind" ? (mut ? null : "read") : b;
    }
    case "return": case "raise": return hit(s.k === "return" ? s.e : s.msg) ?? "rebind"; // nothing after it runs
    case "break": case "continue": return mut ? null : "read"; // leaves the scanned path: assume the worst
    case "expr": case "with": {
      const t = hit(s.e);
      return t ?? (s.k === "with" ? blockEvent(s.body, x, mut) : null);
    }
    case "pass": return null;
  }
  return reads(s, x) ? (mut ? "mut" : "read") : null;
}
export function blockEvent(b: Stmt[], x: string, mut?: Mutates, from = 0): Event {
  for (let i = from; i < b.length; i++) { const r = event(b[i], x, mut); if (r) return r; }
  return null;
}

export interface Parent { block: Stmt[]; idx: number; up: Stmt | null }
export function parents(body: Stmt[]): Map<Stmt, Parent> {
  const m = new Map<Stmt, Parent>();
  const go = (block: Stmt[], up: Stmt | null) => block.forEach((s, idx) => {
    m.set(s, { block, idx, up });
    const inner = (n: any) => { const c = children(n); c.blocks.forEach((b) => go(b, s)); c.exprs.forEach(inner); };
    inner(s);
  });
  go(body, null);
  return m;
}

/** First event on `x` after `s` finishes, following enclosing loops around. */
export function after(ps: Map<Stmt, Parent>, s: Stmt, x: string, mut?: Mutates): Event {
  let cur: Stmt | null = s;
  while (cur) {
    const p: Parent = ps.get(cur)!;
    const r = blockEvent(p.block, x, mut, p.idx + 1);
    if (r) return r;
    const up: Stmt | null = p.up;
    if (up && (up.k === "while" || up.k === "for")) {
      if (up.k === "for" && targetNames(up.target).includes(x)) return "rebind";
      const again = (up.k === "while" && (mut ? mut(up.test, x) && "mut" : reads(up.test, x) && "read")) || blockEvent(up.body, x, mut);
      if (again) return again;
    }
    cur = up;
  }
  return null;
}

/** `out = []; out.append(s); "".join(out)` builds a string: rewrite it to `out = ""; out += s; out`, one buffer instead of one allocation per piece. */
export function stringBuilders(body: Stmt[], params: string[]): Stmt[] {
  const total = new Map<string, number>(), fine = new Map<string, number>(), joined = new Set<string>();
  const add = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const isJoin = (x: any) => x.k === "call" && x.fn.k === "attr" && x.fn.name === "join" && x.fn.e.k === "str" && x.fn.e.v === "" && x.args.length === 1 && x.args[0].k === "name";
  const isAppend = (x: any) => x.k === "expr" && x.e.k === "call" && x.e.fn.k === "attr" && x.e.fn.name === "append" && x.e.fn.e.k === "name" && x.e.args.length === 1;
  const isInit = (x: any) => x.k === "assign" && x.target.k === "name" && x.value.k === "list" && !x.value.els.length;
  const each = (x: any, f: (o: any) => void): void => { if (Array.isArray(x)) x.forEach((y) => each(y, f)); else if (x && typeof x === "object") { f(x); Object.values(x).forEach((y) => each(y, f)); } };
  each(body, (x) => {
    if (x.k === "name") add(total, x.id);
    if (isJoin(x)) { add(fine, x.args[0].id); joined.add(x.args[0].id); }
    else if (isAppend(x)) add(fine, x.e.fn.e.id);
    else if (isInit(x)) add(fine, x.target.id);
  });
  const names = new Set([...joined].filter((n) => !params.includes(n) && total.get(n) === fine.get(n)));
  if (!names.size) return body;
  const go = (x: any): any => {
    if (Array.isArray(x)) return x.map(go);
    if (!x || typeof x !== "object") return x;
    if (isJoin(x) && names.has(x.args[0].id)) return x.args[0];
    if (isAppend(x) && names.has(x.e.fn.e.id)) return { k: "aug", target: x.e.fn.e, op: "+", value: go(x.e.args[0]), line: x.line };
    if (isInit(x) && names.has(x.target.id)) return { ...x, value: { k: "str", v: "", line: x.value.line }, ann: null };
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v)]));
  };
  return go(body);
}
