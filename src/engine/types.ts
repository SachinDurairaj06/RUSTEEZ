import type { Expr, Type } from "./ir.ts";

/** Raised when code cannot be ported faithfully. The message is shown to the user as the blocker. */
export class Unsupported extends Error {
  line?: number;
  constructor(reason: string, line?: number) { super(reason); this.line = line; }
}

export const UNK: Type = { t: "unk" }, INT: Type = { t: "int" }, FLOAT: Type = { t: "float" }, BOOL: Type = { t: "bool" },
  STR: Type = { t: "str" }, CHAR: Type = { t: "char" }, NONE: Type = { t: "none" };
export const list = (e: Type): Type => ({ t: "list", e });
export const opt = (e: Type): Type => e.t === "opt" || e.t === "none" ? e : { t: "opt", e };
export const strip = (t: Type): Type => t.t === "opt" ? t.e : t;
export const same = (a: Type, b: Type): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

export function known(t: Type): boolean {
  switch (t.t) {
    case "unk": return false;
    case "list": case "set": case "opt": return known(t.e);
    case "dict": return known(t.k) && known(t.v);
    case "tuple": return t.es.every(known);
  }
  return true;
}
export function isCopy(t: Type): boolean {
  switch (t.t) {
    case "int": case "float": case "bool": case "char": case "none": case "unk": return true;
    case "tuple": return t.es.every(isCopy);
    case "opt": return isCopy(t.e);
  }
  return false;
}
/** Containers Python and JS share by reference. */
export const isShared = (t: Type): boolean => ["list", "dict", "set", "rec"].includes(strip(t).t);

export function show(t: Type): string {
  switch (t.t) {
    case "unk": return "?";
    case "list": case "set": case "opt": return `${t.t === "list" && t.dq ? "deque" : t.t}[${show(t.e)}]`;
    case "dict": return `dict[${show(t.k)}, ${show(t.v)}]`;
    case "tuple": return `tuple[${t.es.map(show).join(", ")}]`;
    case "rec": case "other": return t.name;
  }
  return t.t;
}

/** Least upper bound of two types, or Unsupported when one variable would need two Rust types. */
export function join(a: Type, b: Type, line?: number): Type {
  if (a.t === "unk") return b;
  if (b.t === "unk" || same(a, b)) return a;
  const pair = (x: string, y: string) => (a.t === x && b.t === y) || (a.t === y && b.t === x);
  if (pair("int", "float")) return FLOAT;
  if (pair("char", "str")) return STR;
  if (a.t === "none") return opt(b);
  if (b.t === "none") return opt(a);
  if (a.t === "opt" || b.t === "opt") return opt(join(strip(a), strip(b), line));
  if (a.t === "list" && b.t === "list" && a.dq === b.dq) return { ...a, e: join(a.e, b.e, line) };
  if (a.t === "set" && b.t === "set") return { t: "set", e: join(a.e, b.e, line) };
  if (a.t === "dict" && b.t === "dict") return { ...a, ...b, k: join(a.k, b.k, line), v: join(a.v, b.v, line), ...(a.d ?? b.d ? { d: a.d ?? b.d } : {}) };
  if (a.t === "tuple" && b.t === "tuple" && a.es.length === b.es.length) return { t: "tuple", es: a.es.map((x, i) => join(x, b.es[i], line)) };
  if (a.t === "tuple" && b.t === "list") return { t: "tuple", es: a.es.map((x) => join(x, b.e, line)) };
  if (a.t === "list" && b.t === "tuple") return join(b, a, line);
  throw new Unsupported(`one value is both ${show(a)} and ${show(b)}`, line);
}

const KEYWORDS = new Set("as async await box break const continue crate do dyn else enum extern false final fn for gen if impl in let loop macro match mod move mut priv pub ref return self Self static struct super trait true try type typeof unsafe unsized use virtual where while yield abstract become override".split(" "));
/** Rust identifier for a source name. */
export function ident(name: string): string {
  const s = name.replace(/\$/g, "_");
  return KEYWORDS.has(s) ? `${s}_` : s;
}
export const snake = (s: string): string => ident(s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]/g, "_").toLowerCase().replace(/^(\d)/, "_$1"));

export function rustStr(s: string): string {
  let out = '"';
  for (const c of s) {
    const n = c.codePointAt(0)!;
    if (c === '"' || c === "\\") out += "\\" + c;
    else if (c === "\n") out += "\\n"; else if (c === "\r") out += "\\r"; else if (c === "\t") out += "\\t";
    else if (n < 32 || n === 127 || (n >= 0xd800 && n < 0xe000)) out += n >= 0xd800 && n < 0xe000 ? "\\u{FFFD}" : `\\u{${n.toString(16)}}`;
    else out += c;
  }
  return out + '"';
}
export const rustChar = (c: string): string => c === "'" ? "'\\''" : c === '"' ? "'\"'" : `'${rustStr(c).slice(1, -1)}'`;
export const isCharLit = (e: Expr): e is Extract<Expr, { k: "str" }> => e.k === "str" && [...e.v].length === 1;

/** Drop parentheses that wrap the whole expression. */
export function bare(c: string): string {
  if (!c.startsWith("(") || !c.endsWith(")")) return c;
  const inner = c.slice(1, -1);
  return paren(inner) === c ? inner : c;
}
/** Parenthesize unless the code is already a single postfix expression. */
export function paren(c: string): string {
  if (/^[-*&!|{]/.test(c) || /^(if|match|move|unsafe|return)\b/.test(c)) return `(${c})`;
  let depth = 0, str = false;
  for (let i = 0; i < c.length; i++) {
    const x = c[i];
    if (str) { if (x === "\\") i++; else if (x === '"') str = false; continue; }
    if (x === '"') { str = true; continue; }
    if (x === "'" ) { const m = /^'(\\u\{\w+\}|\\.|[^\\])'/u.exec(c.slice(i)); if (m) { i += m[0].length - 1; continue; } }
    if ("([{".includes(x)) depth++; else if (")]}".includes(x)) depth--;
    else if (depth === 0 && (x === " " || (x === "." && c[i + 1] === "."))) return `(${c})`;
  }
  return c;
}
