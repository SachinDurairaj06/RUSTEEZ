// One small IR shared by every frontend. Analyzer, inspector and Rust codegen only ever see this.

export type Lang = "python" | "js";

export type Type =
  | { t: "unk" | "int" | "float" | "bool" | "str" | "char" | "none" | "regex" | "match" }
  | { t: "list"; e: Type; /** a deque */ dq?: true }
  | { t: "set"; e: Type }
  | { t: "dict"; k: Type; v: Type; /** default: defaultdict, counter: Counter, map: JS Map */ d?: "default" | "counter" | "map" }
  | { t: "tuple"; es: Type[] }
  | { t: "opt"; e: Type }
  | { t: "rec"; name: string }
  | { t: "other"; name: string };

interface Node { line?: number }
export interface Gen { target: Expr; iter: Expr; ifs: Expr[] }

export type Expr = Node & (
  | { k: "num"; v: string; float: boolean }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "none" }
  | { k: "regex"; v: string; flags: string }
  | { k: "name"; id: string }
  | { k: "bin"; op: string; l: Expr; r: Expr }
  | { k: "un"; op: string; e: Expr }
  | { k: "cmp"; op: string; l: Expr; r: Expr }
  | { k: "logic"; op: "and" | "or" | "??"; l: Expr; r: Expr }
  | { k: "cond"; test: Expr; a: Expr; b: Expr }
  | { k: "call"; fn: Expr; args: Expr[]; kw: Record<string, Expr>; isNew?: boolean }
  | { k: "attr"; e: Expr; name: string }
  | { k: "index"; e: Expr; i: Expr }
  | { k: "slice"; e: Expr; lo: Expr | null; hi: Expr | null; step: Expr | null }
  | { k: "list" | "tuple" | "set"; els: Expr[] }
  | { k: "dict"; keys: Expr[]; vals: Expr[] }
  | { k: "record"; fields: { name: string; e: Expr }[] }
  | { k: "comp"; kind: "list" | "set" | "dict" | "gen"; elt: Expr; val?: Expr; gens: Gen[] }
  | { k: "reduce"; iter: Expr; acc: string; item: Expr; init: Expr; body: Expr }
  | { k: "block"; body: Stmt[] }
  | { k: "fstr"; parts: ({ s: string } | { e: Expr; spec: string })[] }
  | { k: "lambda"; params: string[]; body: Expr }
  | { k: "other"; what: string; kids: Expr[]; bodies?: Stmt[][] }
);

export type Stmt = Node & (
  | { k: "assign"; target: Expr; value: Expr; ann?: Type | null }
  | { k: "aug"; op: string; target: Expr; value: Expr }
  | { k: "expr"; e: Expr }
  | { k: "return"; e: Expr | null }
  | { k: "if"; test: Expr; body: Stmt[]; orelse: Stmt[]; /** a block that a labelled `break` leaves: how for/else is spelled */ label?: string }
  | { k: "while"; test: Expr; body: Stmt[] }
  | { k: "for"; target: Expr; iter: Expr; body: Stmt[] }
  | { k: "with"; e: Expr; as: string; body: Stmt[] }
  | { k: "raise"; name: string; msg: Expr | null }
  | { k: "break" | "continue" | "pass"; label?: string }
  | { k: "other"; what: string; kids: Expr[]; bodies: Stmt[][] }
);

export interface Param { name: string; ann: Type | null; def: Expr | null; /** typed as Float64Array: read without copying */ buf?: boolean }
export interface Func {
  name: string; cls: string | null; params: Param[]; ret: Type | null; body: Stmt[];
  line: number; endLine: number; async: boolean; bad: string | null; decorators: string[];
  /** False for `const f = () => {}`: the drop-in patch cannot rebind it. */
  reassignable: boolean;
  exported: boolean;
}
export interface Import { module: string; name: string | null; as: string; line: number }
export interface RecordDef { name: string; fields: { name: string; ann: Type | null }[] }
export interface ClassDef { name: string; line: number; endLine: number; methods: Func[]; bases: string[] }
export interface Module {
  file: string; lang: Lang; source: string; error?: string;
  /** name of the Rust module, unique in the project */
  rust: string;
  funcs: Func[]; classes: ClassDef[]; consts: Extract<Stmt, { k: "assign" }>[];
  top: Stmt[]; main: Stmt[]; imports: Import[]; records: RecordDef[];
}

/** Direct child expressions and child blocks of any node, for generic walks. */
export function children(n: any): { exprs: Expr[]; blocks: Stmt[][] } {
  const exprs: Expr[] = [], blocks: Stmt[][] = [];
  const add = (v: any) => { if (v && typeof v === "object" && v.k) exprs.push(v); };
  for (const key of ["fn", "target", "e", "l", "r", "test", "a", "b", "i", "lo", "hi", "step", "iter", "init", "item", "value", "msg", "elt", "val"]) add(n[key]);
  for (const key of ["args", "els", "keys", "vals", "kids"]) for (const v of n[key] ?? []) add(v);
  for (const v of Object.values(n.kw ?? {})) add(v);
  for (const f of n.fields ?? []) add(f.e);
  for (const p of n.parts ?? []) add(p.e);
  for (const g of n.gens ?? []) { add(g.iter); add(g.target); g.ifs.forEach(add); }
  if (Array.isArray(n.body)) blocks.push(n.body); else add(n.body);
  if (n.orelse) blocks.push(n.orelse);
  if (n.bodies) blocks.push(...n.bodies);
  return { exprs, blocks };
}

export function walk(n: Expr | Stmt | Stmt[], visit: (n: Expr | Stmt) => void): void {
  if (Array.isArray(n)) { for (const s of n) walk(s, visit); return; }
  visit(n);
  const c = children(n);
  c.exprs.forEach((e) => walk(e, visit));
  c.blocks.forEach((b) => walk(b, visit));
}

/** Dotted path of a name/attribute chain: `np.linalg.norm`, or "" when it is not one. */
export function dotted(e: Expr): string {
  if (e.k === "name") return e.id;
  if (e.k === "attr") { const b = dotted(e.e); return b && `${b}.${e.name}`; }
  return "";
}
