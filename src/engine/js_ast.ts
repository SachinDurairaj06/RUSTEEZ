// JS/TS frontend: Babel AST -> IR. Block scopes are flattened by renaming, so each IR name is one variable.
import { parse, parseExpression } from "@babel/parser";
import type { RecordDef, Expr, Func, Module, Stmt, Type } from "./ir.ts";

type N = any;
const other = (what: string, kids: Expr[] = [], bodies: Stmt[][] = []): any => ({ k: "other", what, kids, bodies });
const num = (v: number): Expr => ({ k: "num", v: String(v), float: !Number.isInteger(v) });
/** A call to an engine helper. The `#` keeps it apart from a function the project itself calls `range`. */
const call = (fn: string, ...args: Expr[]): Expr => ({ k: "call", fn: { k: "name", id: `#${fn}` }, args, kw: {} });
const method = (e: Expr, name: string, ...args: Expr[]): Expr => ({ k: "call", fn: { k: "attr", e, name }, args, kw: {} });
const isFn = (n: N) => n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression";

export function tsType(n: N): Type | null {
  if (!n) return null;
  if (n.type === "TSTypeAnnotation") return tsType(n.typeAnnotation);
  const args: N[] = (n.typeArguments ?? n.typeParameters)?.params ?? [];
  switch (n.type) {
    case "TSNumberKeyword": return { t: "float" };
    case "TSStringKeyword": return { t: "str" };
    case "TSBooleanKeyword": return { t: "bool" };
    case "TSVoidKeyword": case "TSUndefinedKeyword": case "TSNullKeyword": return { t: "none" };
    case "TSParenthesizedType": return tsType(n.typeAnnotation);
    case "TSTypeOperator": return tsType(n.typeAnnotation);
    case "TSArrayType": return { t: "list", e: tsType(n.elementType)! };
    case "TSTupleType": return { t: "tuple", es: n.elementTypes.map((x: N) => tsType(x.type === "TSNamedTupleMember" ? x.elementType : x)) };
    case "TSUnionType": {
      const ts = n.types.map(tsType) as Type[], rest = ts.filter((x) => x.t !== "none");
      if (rest.length === 1 && ts.length > 1) return { t: "opt", e: rest[0] };
      if (n.types.every((x: N) => x.type === "TSLiteralType" && x.literal.type === "StringLiteral")) return { t: "str" };
      return { t: "other", name: "union type" };
    }
    case "TSTypeReference": {
      const name = n.typeName?.name ?? "";
      if ((name === "Array" || name === "ReadonlyArray") && args[0]) return { t: "list", e: tsType(args[0])! };
      if (name === "Float64Array") return { t: "list", e: { t: "float" } };
      if ((name === "Set" || name === "ReadonlySet") && args[0]) return { t: "set", e: tsType(args[0])! };
      if ((name === "Map" || name === "ReadonlyMap" || name === "Record") && args[1]) return { t: "dict", k: tsType(args[0])!, v: tsType(args[1])!, ...(name === "Record" ? {} : { d: "map" as const }) };
      return args.length ? { t: "other", name: `${name}<…>` } : { t: "rec", name };
    }
    case "TSTypeLiteral": {
      const ix = n.members.find((m: N) => m.type === "TSIndexSignature");
      if (ix && n.members.length === 1) return { t: "dict", k: { t: "str" }, v: tsType(ix.typeAnnotation)! };
      const shape = propertyTypes(n.members);
      return { t: "other", name: "inline object type", ...(shape ? { fields: shape } : {}) } as Type;
    }
  }
  return { t: "other", name: n.type.replace(/^TS/, "") };
}

const propertyTypes = (ms: N[]): RecordDef["fields"] | null => ms.every((x) => x.type === "TSPropertySignature" && x.key.type === "Identifier")
  ? ms.map((x) => { const a = tsType(x.typeAnnotation); return { name: x.key.name, ann: x.optional && a ? { t: "opt", e: a } as Type : a }; }) : null;

/** The shape of an inline object type is inferred from the objects that are stored instead. */
const settled = (t: Type | null): Type | null => t && JSON.stringify(t).includes("inline object type") ? null : t;

class Conv {
  used = new Set<string>();
  scopes: Map<string, string>[] = [new Map()];

  declare(name: string): string {
    let out = name;
    for (let i = 2; this.used.has(out); i++) out = `${name}_${i}`;
    this.used.add(out);
    this.scopes.at(-1)!.set(name, out);
    return out;
  }
  look(name: string): string {
    for (let i = this.scopes.length - 1; i >= 0; i--) { const v = this.scopes[i].get(name); if (v) return v; }
    return name;
  }
  scoped<T>(f: () => T): T { this.scopes.push(new Map()); try { return f(); } finally { this.scopes.pop(); } }

  e(n: N): Expr {
    const r = this.ex(n);
    r.line ??= n?.loc?.start.line;
    return r;
  }
  es(ns: N[]): Expr[] { return ns.map((x) => x ? this.e(x) : other("array hole")); }

  /** Declare a binding pattern and return its IR target. */
  pat(n: N): Expr {
    if (n.type === "Identifier") return { k: "name", id: this.declare(n.name) };
    if (n.type === "ArrayPattern" && n.elements.every((x: N) => x && x.type !== "RestElement")) return { k: "tuple", els: n.elements.map((x: N) => this.pat(x)) };
    return other("destructuring pattern");
  }

  /** Inline an arrow/function callback: its parameters as targets and its body as an expression. */
  lambda(fn: N, f: (params: Expr[], body: Expr) => Expr): Expr {
    if (fn.async || fn.generator) return other("async/generator callback", []);
    return this.scoped(() => {
      const ps = fn.params.map((p: N) => this.pat(p));
      let body: Expr;
      if (fn.body.type !== "BlockStatement") body = this.e(fn.body);
      else if (fn.body.body.length === 1 && fn.body.body[0].type === "ReturnStatement" && fn.body.body[0].argument) body = this.e(fn.body.body[0].argument);
      else body = { k: "block", body: this.block(fn.body.body) };
      return f(ps, body);
    });
  }

  arrayCallback(obj: Expr, name: string, args: N[]): Expr | null {
    const fn = args[0];
    if (!isFn(fn)) return null;
    const over = (ps: Expr[], elt: Expr, ifs: Expr[], kind: "list" | "gen"): Expr => ({
      k: "comp", kind, elt, gens: [ps.length > 1
        ? { target: { k: "tuple", els: [ps[1], ps[0]] }, iter: call("enumerate", obj), ifs }
        : { target: ps[0] ?? { k: "name", id: "_" }, iter: obj, ifs }],
    });
    if (name === "reduce" && args.length === 2) {
      const init = this.e(args[1]);
      return this.lambda(fn, (ps, body) => ps[0]?.k === "name" && ps.length === 2
        ? { k: "reduce", iter: obj, acc: ps[0].id, item: ps[1], init, body }
        : other("reduce with an index argument", [obj, body]));
    }
    return this.lambda(fn, (ps, body) => {
      // xs.filter(f).map(g): one pass instead of an intermediate copy
      if (obj.k === "comp" && obj.kind === "list" && obj.elt.k === "name" && obj.gens.length === 1 && ps.length === 1 && ps[0].k === "name" && body.k !== "block") {
        const g = obj.gens[0], from = ps[0].id, to = obj.elt;
        const sub = <T,>(x: T): T => JSON.parse(JSON.stringify(x), (_k, v) => v && v.k === "name" && v.id === from ? { ...v, id: to.id } : v);
        if (name === "map") return { ...obj, elt: sub(body) };
        if (name === "filter") return { ...obj, gens: [{ ...g, ifs: [...g.ifs, sub(body)] }] };
        if (name === "some" || name === "every") return call(name === "some" ? "any" : "all", { ...obj, kind: "gen", elt: sub(body) });
      }
      if (ps.length > 2) return other(`.${name}() callback with 3 arguments`, [obj, body]);
      switch (name) {
        case "map": return over(ps, body, [], "list");
        case "filter": return ps[0]?.k === "name" ? over(ps, ps[0], [body], "list") : other("filter pattern", [obj, body]);
        case "some": return call("any", over(ps, body, [], "gen"));
        case "every": return call("all", over(ps, body, [], "gen"));
        case "find": if (ps[0]?.k === "name") return call("next", over(ps, ps[0], [body], "gen"), { k: "none" });
      }
      return other(`.${name}() callback`, [obj, body]);
    });
  }

  ex(n: N): Expr {
    switch (n.type) {
      case "NumericLiteral": return num(n.value);
      case "StringLiteral": return { k: "str", v: n.value };
      case "BooleanLiteral": return { k: "bool", v: n.value };
      case "NullLiteral": return { k: "none" };
      case "RegExpLiteral": return { k: "regex", v: n.pattern, flags: n.flags };
      case "Identifier":
        if (n.name === "undefined") return { k: "none" };
        return { k: "name", id: this.look(n.name) };
      case "ParenthesizedExpression": case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression": return this.e(n.expression);
      case "TemplateLiteral": {
        const parts: any[] = [];
        n.quasis.forEach((q: N, i: number) => {
          if (q.value.cooked) parts.push({ s: q.value.cooked });
          if (n.expressions[i]) parts.push({ e: this.e(n.expressions[i]), spec: "" });
        });
        return { k: "fstr", parts };
      }
      case "BinaryExpression": {
        const l = this.e(n.left), r = this.e(n.right);
        const cmp = ({ "==": "==", "===": "==", "!=": "!=", "!==": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">=" } as any)[n.operator];
        if (cmp) {
          if (cmp === "==" || cmp === "!=") {
            if (r.k === "none" || l.k === "none") return { k: "cmp", op: cmp === "==" ? "is" : "isnot", l: r.k === "none" ? l : r, r: { k: "none" } };
          }
          return { k: "cmp", op: cmp, l, r };
        }
        if (n.operator === "in") return { k: "cmp", op: "in", l, r };
        if (n.operator === "instanceof") return other("instanceof", [l, r]);
        return { k: "bin", op: n.operator, l, r };
      }
      case "LogicalExpression": return { k: "logic", op: n.operator === "&&" ? "and" : n.operator === "||" ? "or" : "??", l: this.e(n.left), r: this.e(n.right) };
      case "UnaryExpression": {
        const e = this.e(n.argument);
        if (n.operator === "!") return { k: "un", op: "not", e };
        if (["-", "+", "~"].includes(n.operator)) return { k: "un", op: n.operator, e };
        return other(n.operator, [e]);
      }
      case "ConditionalExpression": return { k: "cond", test: this.e(n.test), a: this.e(n.consequent), b: this.e(n.alternate) };
      case "MemberExpression": {
        const e = this.e(n.object);
        return n.computed ? { k: "index", e, i: this.e(n.property) } : { k: "attr", e, name: n.property.name };
      }
      case "ArrayExpression": return n.elements.some((x: N) => x?.type === "SpreadElement")
        ? (n.elements.length === 1 ? call("list", this.e(n.elements[0].argument)) : other("array spread", n.elements.map((x: N) => this.e(x.argument ?? x))))
        : { k: "list", els: this.es(n.elements) };
      case "ObjectExpression": {
        if (!n.properties.length) return { k: "dict", keys: [], vals: [] };
        const ok = n.properties.every((p: N) => p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier");
        if (!ok && n.properties.every((p: N) => p.type === "ObjectProperty" && !p.computed && (p.key.type === "Identifier" || p.key.type === "StringLiteral")))
          return { k: "dict", keys: n.properties.map((p: N) => ({ k: "str", v: p.key.name ?? p.key.value })), vals: n.properties.map((p: N) => this.e(p.value)) };
        if (!ok) return other("object literal with spread, methods or computed keys", n.properties.map((p: N) => p.value ?? p.argument).filter(Boolean).map((x: N) => this.e(x)));
        return { k: "record", fields: n.properties.map((p: N) => ({ name: p.key.name, e: this.e(p.value) })) };
      }
      case "CallExpression": {
        const c = n.callee;
        if (c.type === "MemberExpression" && !c.computed) {
          if (c.object.type === "Identifier" && c.object.name === "Array" && c.property.name === "from" && isFn(n.arguments[1])) {
            const src = n.arguments[0];
            const len = src.type === "ObjectExpression" && src.properties.find((p: N) => p.key?.name === "length");
            const iter = len ? call("range", call("__floor", this.e(len.value))) : this.e(src);
            return this.lambda(n.arguments[1], (ps, body) => ({
              k: "comp", kind: "list", elt: body,
              gens: [{ target: len ? ps[1] ?? { k: "name", id: "_" } : ps[0], iter, ifs: [] }],
            }));
          }
          if (["map", "filter", "some", "every", "reduce", "find", "findIndex", "flatMap"].includes(c.property.name)) {
            const r = this.arrayCallback(this.e(c.object), c.property.name, n.arguments);
            if (r) return r;
          }
        }
        return { k: "call", fn: this.e(c), args: this.es(n.arguments), kw: {} };
      }
      case "NewExpression": return { k: "call", fn: this.e(n.callee), args: this.es(n.arguments), kw: {}, isNew: true };
      case "ArrowFunctionExpression": case "FunctionExpression":
        return this.lambda(n, (ps, body) => ps.every((p) => p.k === "name")
          ? { k: "lambda", params: ps.map((p: any) => p.id), body } : other("callback with patterns", [body]));
      case "AwaitExpression": return other("await", [this.e(n.argument)]);
      case "SpreadElement": return other("spread", [this.e(n.argument)]);
      case "AssignmentExpression": case "UpdateExpression": return other("assignment used as an expression", [this.e(n.right ?? n.argument)]);
      case "OptionalMemberExpression": return other("optional chaining", [this.e(n.object)]);
      case "OptionalCallExpression": return other("optional chaining", [this.e(n.callee)]);
    }
    return other(n.type);
  }

  block(ns: N[]): Stmt[] {
    return ns.flatMap((n) => this.s(n).map((s) => { s.line ??= n.loc?.start.line; return s; }));
  }
  body(n: N): Stmt[] { return this.scoped(() => this.block(n.type === "BlockStatement" ? n.body : [n])); }

  s(n: N): Stmt[] {
    switch (n.type) {
      case "EmptyStatement": case "TSInterfaceDeclaration": case "TSTypeAliasDeclaration": return [];
      case "BlockStatement": return this.scoped(() => this.block(n.body));
      case "VariableDeclaration": return n.declarations.map((d: N): Stmt => {
        const value = d.init ? this.e(d.init) : null, written = tsType(d.id.typeAnnotation), target = this.pat(d.id);
        const ann = settled(written);
        // `let x;` keeps its annotation; an untyped one is picked up at its first assignment.
        if (!value) return ann && ann.t !== "opt" ? { k: "assign", target, value: { k: "other", what: "default", kids: [] }, ann } : { k: "pass" };
        return { k: "assign", target, value, ann };
      });
      case "ExpressionStatement": return this.exprStmt(n.expression);
      case "ReturnStatement": return [{ k: "return", e: n.argument ? this.e(n.argument) : null }];
      case "IfStatement": return [{ k: "if", test: this.e(n.test), body: this.body(n.consequent), orelse: n.alternate ? this.body(n.alternate) : [] }];
      case "WhileStatement": return [{ k: "while", test: this.e(n.test), body: this.body(n.body) }];
      case "ForStatement": return this.scoped(() => this.cfor(n));
      case "ForOfStatement": case "ForInStatement": {
        const iter = this.e(n.right);
        return this.scoped(() => {
          if (n.left.type !== "VariableDeclaration") return [other("for-of over an outer variable", [iter], [this.body(n.body)])];
          const target = this.pat(n.left.declarations[0].id);
          return [{ k: "for", target, iter: n.type === "ForInStatement" ? method({ k: "name", id: "Object" }, "keys", iter) : iter, body: this.body(n.body) }];
        });
      }
      case "BreakStatement": case "ContinueStatement": return n.label ? [other("labelled break/continue")] : [{ k: n.type === "BreakStatement" ? "break" : "continue" }];
      case "ThrowStatement": {
        const a = n.argument;
        return [a.type === "NewExpression" ? { k: "raise", name: a.callee.name ?? "Error", msg: a.arguments[0] ? this.e(a.arguments[0]) : null } : other("throw of a computed value", [this.e(a)])];
      }
      case "TryStatement": return [other("try/catch", [], [n.block, n.handler?.body, n.finalizer].filter(Boolean).map((b) => this.body(b)))];
      case "FunctionDeclaration": return [other("nested function", [], [this.body(n.body)])];
      case "SwitchStatement": return this.switch(n) ?? [other("switch", [this.e(n.discriminant)], n.cases.map((c: N) => this.scoped(() => this.block(c.consequent))))];
      case "DoWhileStatement": {
        const body = this.body(n.body);
        // `continue` must still run the test, which the rewrite below would skip
        if (!/"k":"continue"/.test(JSON.stringify(body))) return [{ k: "while", test: { k: "bool", v: true }, body: [...body, { k: "if", test: { k: "un", op: "not", e: this.e(n.test) }, body: [{ k: "break" }], orelse: [] }] }];
        return [other("do/while", [this.e(n.test)], [body])];
      }
    }
    return [other(n.type)];
  }

  /** if/else chain for a switch whose cases never fall through, or null. */
  switch(n: N): Stmt[] | null {
    const subject = this.e(n.discriminant);
    if (hasCall(subject)) return null;
    const arms: { tests: Expr[]; body: Stmt[] }[] = [];
    let tests: Expr[] = [], open = false;
    for (const [i, c] of n.cases.entries()) {
      if (open || (!c.test && i !== n.cases.length - 1)) return null;
      if (c.test) tests.push({ k: "cmp", op: "==", l: subject, r: this.e(c.test) });
      else tests = [];
      if (!c.consequent.length && i < n.cases.length - 1) continue;
      const stmts = c.consequent.length === 1 && c.consequent[0].type === "BlockStatement" ? c.consequent[0].body : c.consequent, last = stmts.at(-1);
      const body = this.scoped(() => this.block(last?.type === "BreakStatement" && !last.label ? stmts.slice(0, -1) : stmts));
      if (/"k":"break"/.test(JSON.stringify(body))) return null;
      open = !["BreakStatement", "ReturnStatement", "ThrowStatement", "ContinueStatement"].includes(last?.type);
      arms.push({ tests, body });
      tests = [];
    }
    return arms.reduceRight<Stmt[]>((rest, a) => a.tests.length ? [{ k: "if", test: a.tests.reduce((l, r) => ({ k: "logic", op: "or", l, r })), body: a.body, orelse: rest }] : a.body, []);
  }

  exprStmt(n: N): Stmt[] {
    if (n.type === "AssignmentExpression") {
      const value = this.e(n.right);
      if (n.left.type === "ArrayPattern") return [{ k: "assign", target: { k: "tuple", els: n.left.elements.map((x: N) => this.e(x)) }, value: value.k === "list" ? { k: "tuple", els: value.els } : value }];
      const target = this.e(n.left);
      if (n.operator === "=") return [{ k: "assign", target, value }];
      if (["??=", "||=", "&&="].includes(n.operator)) return [{ k: "assign", target, value: { k: "logic", op: n.operator === "??=" ? "??" : n.operator === "||=" ? "or" : "and", l: target, r: value } }];
      return [{ k: "aug", op: n.operator.slice(0, -1), target, value }];
    }
    if (n.type === "UpdateExpression") return [{ k: "aug", op: n.operator[0], target: this.e(n.argument), value: num(1) }];
    if (n.type === "SequenceExpression") return n.expressions.flatMap((x: N) => this.exprStmt(x));
    if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && n.callee.property.name === "forEach" && isFn(n.arguments[0]) && n.arguments[0].body.type === "BlockStatement") {
      const iter = this.e(n.callee.object), fn = n.arguments[0];
      return this.scoped(() => {
        const ps = fn.params.map((p: N) => this.pat(p));
        const body = this.block(fn.body.body).map((s) => s);
        if (ps.length === 0 || ps.length > 2 || hasReturn(body)) return [other(".forEach() with return", [iter], [body])];
        return [{ k: "for", target: ps.length === 2 ? { k: "tuple", els: [ps[1], ps[0]] } : ps[0], iter: ps.length === 2 ? call("enumerate", iter) : iter, body }];
      });
    }
    return [{ k: "expr", e: this.e(n) }];
  }

  /** `for (let i = a; i < b; i += s)` becomes a range loop when that is provably the same, else a while loop. */
  cfor(n: N): Stmt[] {
    const init = n.init ? this.s(n.init.type === "VariableDeclaration" ? n.init : { type: "ExpressionStatement", expression: n.init }) : [];
    const test: Expr = n.test ? this.e(n.test) : { k: "bool", v: true };
    const update = n.update ? this.exprStmt(n.update) : [];
    const body = this.body(n.body);
    const u = update[0], i = init[0];
    if (init.length === 1 && i.k === "assign" && i.target.k === "name" && n.init.type === "VariableDeclaration" && update.length === 1 && u.k === "aug" && u.target.k === "name" &&
      u.target.id === i.target.id && (u.op === "+" || u.op === "-") && u.value.k === "num" && !u.value.float && Number(u.value.v) > 0 && test.k === "cmp" && test.l.k === "name" && test.l.id === i.target.id) {
      const v = i.target.id, up = u.op === "+";
      const okOp = up ? test.op === "<" || test.op === "<=" : test.op === ">" || test.op === ">=";
      const touched = mutated(body);
      const names = new Set<string>();
      collectNames(test.r, names);
      if (okOp && !touched.has(v) && ![...names].some((x) => touched.has(x)) && !names.has(v) && !hasCall(test.r)) {
        const one = num(1);
        const stop: Expr = test.op === "<=" ? { k: "bin", op: "+", l: call("__floor", test.r), r: one } : test.op === ">=" ? { k: "bin", op: "-", l: test.r, r: one } : call("__ceil", test.r);
        return [{ k: "for", target: i.target, iter: call("range", i.value, stop, up ? u.value : { k: "un", op: "-", e: u.value }), body, line: n.loc?.start.line }];
      }
    }
    return [...init, { k: "while", test, body: [...withUpdate(body, update), ...structuredClone(update)], line: n.loc?.start.line }];
  }
}

function hasReturn(body: Stmt[]): boolean {
  return body.some((s: any) => s.k === "return" || [s.body, s.orelse, ...(s.bodies ?? [])].some((b) => Array.isArray(b) && hasReturn(b)));
}
function withUpdate(body: Stmt[], update: Stmt[]): Stmt[] {
  return body.flatMap((s): Stmt[] => s.k === "continue" ? [...structuredClone(update), s] : s.k === "if" ? [{ ...s, body: withUpdate(s.body, update), orelse: withUpdate(s.orelse, update) }] : [s]);
}
function collectNames(e: any, out: Set<string>): void {
  if (!e || typeof e !== "object") return;
  if (e.k === "name") out.add(e.id);
  for (const v of Object.values(e)) if (v && typeof v === "object") Array.isArray(v) ? v.forEach((x) => collectNames(x, out)) : collectNames(v, out);
}
function hasCall(e: any): boolean {
  return !!e && typeof e === "object" && (e.k === "call" || Object.values(e).some((v) => Array.isArray(v) ? v.some(hasCall) : hasCall(v)));
}
const MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "set", "delete", "add", "clear", "sort", "reverse", "fill"]);
function rootName(e: any): string { while (e && (e.k === "index" || e.k === "attr")) e = e.e; return e?.k === "name" ? e.id : ""; }
/** Names rebound or changed in place anywhere below a block. */
function mutated(n: any, out = new Set<string>()): Set<string> {
  if (Array.isArray(n)) { n.forEach((x) => mutated(x, out)); return out; }
  if (!n || typeof n !== "object") return out;
  if (n.k === "assign" || n.k === "aug") (n.target.k === "tuple" ? n.target.els : [n.target]).forEach((t: any) => out.add(rootName(t)));
  if (n.k === "call") {
    if (n.fn.k === "attr" && MUTATORS.has(n.fn.name)) out.add(rootName(n.fn.e));
    if (n.fn.k === "name") n.args.forEach((a: any) => out.add(rootName(a))); // the callee may change its argument
  }
  Object.values(n).forEach((v) => mutated(v, out));
  return out;
}

function jsdoc(n: N): { params: Map<string, Type | null>; ret: Type | null; bufs: Set<string> } {
  const params = new Map<string, Type | null>(), bufs = new Set<string>();
  let ret: Type | null = null;
  const text = (n.leadingComments ?? []).filter((c: N) => c.type === "CommentBlock").map((c: N) => c.value).join("\n");
  const ty = (s: string) => { try { return tsType((parseExpression(`0 as ${s}`, { plugins: ["typescript"] }) as N).typeAnnotation); } catch { return null; } };
  for (const m of text.matchAll(/@param\s+\{([^}]+)\}\s+(\w+)/g)) { params.set(m[2], ty(m[1])); if (m[1].trim() === "Float64Array") bufs.add(m[2]); }
  const r = /@returns?\s+\{([^}]+)\}/.exec(text);
  if (r) ret = ty(r[1]);
  return { params, ret, bufs };
}

function func(name: string, fn: N, outer: N, opts: { cls?: string; exported?: boolean; reassignable?: boolean }): Func {
  const c = new Conv(), doc = jsdoc(outer);
  let bad: string | null = fn.generator ? "generator function" : null;
  const params = fn.params.map((p: N) => {
    const def = p.type === "AssignmentPattern" ? p.right : null, id = def ? p.left : p;
    if (id.type !== "Identifier") { bad = "destructured or rest parameters"; return { name: "_", ann: null, def: null }; }
    let ann = tsType(id.typeAnnotation) ?? doc.params.get(id.name) ?? null;
    if (id.optional && ann) ann = { t: "opt", e: ann };
    const buf = id.typeAnnotation?.typeAnnotation?.typeName?.name === "Float64Array" || doc.bufs.has(id.name);
    return { name: c.declare(id.name), ann, def: def ? c.e(def) : null, ...(buf ? { buf } : {}) };
  });
  const body = fn.body.type === "BlockStatement" ? c.block(fn.body.body) : [{ k: "return", e: c.e(fn.body), line: fn.loc.start.line } as Stmt];
  return {
    name, cls: opts.cls ?? null, params, ret: settled(tsType(fn.returnType) ?? doc.ret), body, line: outer.loc.start.line, endLine: outer.loc.end.line,
    async: !!fn.async, bad, decorators: [], reassignable: opts.reassignable ?? true, exported: !!opts.exported,
  };
}

export function parseJs(file: string, source: string): Module {
  const m: Module = { file, lang: "js", source, rust: "", funcs: [], classes: [], consts: [], top: [], main: [], imports: [], records: [] };
  let ast: N;
  try {
    const ts = /\.[cm]?tsx?$/.test(file);
    ast = parse(source, { sourceType: "unambiguous", allowReturnOutsideFunction: true, errorRecovery: false, plugins: [ts ? "typescript" : "flow", ...(/x$|\.js$/.test(file) ? ["jsx"] : [])] as any });
  } catch (err: any) { return { ...m, error: `SyntaxError: ${err.message}` }; }
  const c = new Conv();
  const fields = propertyTypes;
  const visit = (n: N, outer: N, exported: boolean) => {
    switch (n.type) {
      case "ExportNamedDeclaration": case "ExportDefaultDeclaration": if (n.declaration) visit(n.declaration, n, true); return;
      case "ImportDeclaration":
        for (const s of n.specifiers) m.imports.push({ module: n.source.value, name: s.type === "ImportSpecifier" ? s.imported.name : null, as: s.local.name, line: n.loc.start.line });
        if (!n.specifiers.length) m.imports.push({ module: n.source.value, name: null, as: n.source.value, line: n.loc.start.line });
        return;
      case "TSInterfaceDeclaration": { const f = fields(n.body.body); if (f && !n.extends?.length) m.records.push({ name: n.id.name, fields: f }); return; }
      case "TSTypeAliasDeclaration": { const f = n.typeAnnotation.type === "TSTypeLiteral" && fields(n.typeAnnotation.members); if (f) m.records.push({ name: n.id.name, fields: f }); return; }
      case "FunctionDeclaration": m.funcs.push(func(n.id?.name ?? "default", n, outer, { exported })); return;
      case "ClassDeclaration":
        m.classes.push({
          name: n.id?.name ?? "default", line: outer.loc.start.line, endLine: outer.loc.end.line, bases: n.superClass?.name ? [n.superClass.name] : [],
          methods: n.body.body.filter((x: N) => x.type === "ClassMethod").map((x: N) => func(x.key.name ?? "?", x, x, { cls: n.id?.name ?? "default", reassignable: false })),
        });
        return;
      case "VariableDeclaration":
        for (const d of n.declarations) {
          const init = d.init;
          if (isFn(init)) { m.funcs.push(func(d.id.name, init, outer, { exported, reassignable: false })); continue; }
          if (init?.type === "CallExpression" && init.callee.name === "require" && init.arguments[0]?.type === "StringLiteral") {
            const mod = init.arguments[0].value;
            if (d.id.type === "ObjectPattern") for (const p of d.id.properties) m.imports.push({ module: mod, name: p.key?.name, as: p.value?.name, line: n.loc.start.line });
            else m.imports.push({ module: mod, name: null, as: d.id.name, line: n.loc.start.line });
            continue;
          }
          for (const s of c.s({ ...n, declarations: [d] })) { s.line = n.loc.start.line; s.k === "assign" && s.target.k === "name" ? m.consts.push(s) : m.top.push(s); }
        }
        return;
      default: m.top.push(...c.block([n]));
    }
  };
  for (const n of ast.program.body) visit(n, n, false);
  // inline object types of parameters and interface fields become records of their own
  const named = (t: Type | null): Type | null => t && JSON.parse(JSON.stringify(t), (_k, v) => {
    if (v?.t !== "other" || !v.fields) return v;
    const old = m.records.find((r) => JSON.stringify(r.fields) === JSON.stringify(v.fields));
    if (old) return { t: "rec", name: old.name };
    let name = "Item" + v.fields.slice(0, 3).map((f: { name: string }) => f.name[0].toUpperCase() + f.name.slice(1)).join("");
    while (m.records.some((r) => r.name === name)) name += "X";
    m.records.push({ name, fields: v.fields });
    return { t: "rec", name };
  });
  for (const r of [...m.records]) for (const f of r.fields) f.ann = named(f.ann);
  for (const f of [...m.funcs, ...m.classes.flatMap((x) => x.methods)]) for (const p of f.params) p.ann = named(p.ann);
  return m;
}
