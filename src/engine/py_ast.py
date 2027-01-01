"""RUSTEEZ Python frontend: stdin [{file, source}] -> stdout [Module IR]. Standard library only.

Node shapes are documented in ir.ts. The code under analysis is parsed, never executed.
"""
import ast
import json
import sys

BIN = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*", ast.Div: "/", ast.FloorDiv: "//", ast.Mod: "%", ast.Pow: "**",
       ast.BitAnd: "&", ast.BitOr: "|", ast.BitXor: "^", ast.LShift: "<<", ast.RShift: ">>", ast.MatMult: "@"}
CMP = {ast.Eq: "==", ast.NotEq: "!=", ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">=",
       ast.In: "in", ast.NotIn: "notin", ast.Is: "is", ast.IsNot: "isnot"}
UN = {ast.USub: "-", ast.UAdd: "+", ast.Not: "not", ast.Invert: "~"}
SIMPLE = {"int": "int", "float": "float", "str": "str", "bool": "bool", "None": "none"}
LISTY = {"list", "List", "Sequence", "Iterable", "Collection", "MutableSequence"}
DICTY = {"dict", "Dict", "Mapping", "MutableMapping"}


def ann(n):
    """Annotation -> type JSON, or None when there is no annotation."""
    if n is None:
        return None
    if isinstance(n, ast.Constant):
        if n.value is None:
            return {"t": "none"}
        if isinstance(n.value, str):
            try:
                return ann(ast.parse(n.value, mode="eval").body)
            except SyntaxError:
                pass
    if isinstance(n, ast.Name):
        if n.id in SIMPLE:
            return {"t": SIMPLE[n.id]}
        if n.id in LISTY:
            return {"t": "list", "e": {"t": "unk"}}
        if n.id in DICTY:
            return {"t": "dict", "k": {"t": "unk"}, "v": {"t": "unk"}}
        if n.id in ("set", "Set"):
            return {"t": "set", "e": {"t": "unk"}}
        if n.id == "tuple":
            return {"t": "unk"}
        return {"t": "rec", "name": n.id}
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr):
        a, b = ann(n.left), ann(n.right)
        if b == {"t": "none"}:
            return {"t": "opt", "e": a}
        if a == {"t": "none"}:
            return {"t": "opt", "e": b}
    if isinstance(n, ast.Subscript):
        base = n.value.attr if isinstance(n.value, ast.Attribute) else getattr(n.value, "id", "")
        args = n.slice.elts if isinstance(n.slice, ast.Tuple) else [n.slice]
        if base in LISTY and len(args) == 1:
            return {"t": "list", "e": ann(args[0])}
        if base in ("set", "Set", "frozenset", "FrozenSet") and len(args) == 1:
            return {"t": "set", "e": ann(args[0])}
        if base in DICTY and len(args) == 2:
            return {"t": "dict", "k": ann(args[0]), "v": ann(args[1])}
        if base == "Counter":
            return {"t": "dict", "k": ann(args[0]), "v": {"t": "int"}, "d": "counter"}
        if base in ("defaultdict", "DefaultDict") and len(args) == 2:
            return {"t": "dict", "k": ann(args[0]), "v": ann(args[1]), "d": "default"}
        if base == "Optional":
            return {"t": "opt", "e": ann(args[0])}
        if base in ("tuple", "Tuple") and not any(isinstance(a, ast.Constant) and a.value is Ellipsis for a in args):
            return {"t": "tuple", "es": [ann(a) for a in args]}
    return {"t": "other", "name": ast.unparse(n)}


def label_breaks(body, label):
    """Point the breaks of this loop, not those of loops inside it, at `label`."""
    n = 0
    for s in body:
        if s["k"] == "break" and "label" not in s:
            s["label"] = label
            n += 1
        elif s["k"] in ("if", "with"):
            n += label_breaks(s["body"], label) + label_breaks(s.get("orelse", []), label)
    return n


class Conv:
    def __init__(self):
        self.used = set()
        self.scopes = []

    # names -----------------------------------------------------------------
    def fresh(self, name):
        out, i = name, 2
        while out in self.used:
            out, i = f"{name}_{i}", i + 1
        self.used.add(out)
        return out

    def look(self, name):
        for s in reversed(self.scopes):
            if name in s:
                return s[name]
        return name

    def bind(self, target, scope):
        for n in ast.walk(target):
            if isinstance(n, ast.Name):
                scope[n.id] = self.fresh(n.id)

    # expressions -----------------------------------------------------------
    def es(self, xs):
        return [self.e(x) for x in xs]

    def other(self, n, what):
        kids = [self.e(c) for c in ast.iter_child_nodes(n) if isinstance(c, ast.expr)]
        return {"k": "other", "what": what, "kids": kids}

    def e(self, n):
        r = self._e(n)
        if hasattr(n, "lineno"):
            r["line"] = n.lineno
        return r

    def _e(self, n):
        t = type(n)
        if t is ast.Constant:
            v = n.value
            if v is None:
                return {"k": "none"}
            if isinstance(v, bool):
                return {"k": "bool", "v": v}
            if isinstance(v, int):
                return {"k": "num", "v": str(v), "float": False}
            if isinstance(v, float):
                return {"k": "num", "v": repr(v), "float": True}
            if isinstance(v, str):
                return {"k": "str", "v": v}
            return {"k": "other", "what": f"{type(v).__name__} literal", "kids": []}
        if t is ast.Name:
            return {"k": "name", "id": self.look(n.id)}
        if t is ast.BinOp:
            return {"k": "bin", "op": BIN[type(n.op)], "l": self.e(n.left), "r": self.e(n.right)}
        if t is ast.UnaryOp:
            return {"k": "un", "op": UN[type(n.op)], "e": self.e(n.operand)}
        if t is ast.BoolOp:
            op = "and" if isinstance(n.op, ast.And) else "or"
            out = self.e(n.values[0])
            for v in n.values[1:]:
                out = {"k": "logic", "op": op, "l": out, "r": self.e(v)}
            return out
        if t is ast.Compare:
            parts, left = [], n.left
            for op, right in zip(n.ops, n.comparators):
                parts.append({"k": "cmp", "op": CMP[type(op)], "l": self.e(left), "r": self.e(right)})
                left = right
            out = parts[0]
            for p in parts[1:]:
                out = {"k": "logic", "op": "and", "l": out, "r": p}
            return out
        if t is ast.IfExp:
            return {"k": "cond", "test": self.e(n.test), "a": self.e(n.body), "b": self.e(n.orelse)}
        if t is ast.Call:
            if any(k.arg is None for k in n.keywords):
                return self.other(n, "**kwargs call")
            return {"k": "call", "fn": self.e(n.func), "args": self.es(n.args),
                    "kw": {k.arg: self.e(k.value) for k in n.keywords}}
        if t is ast.Attribute:
            return {"k": "attr", "e": self.e(n.value), "name": n.attr}
        if t is ast.Subscript:
            s = n.slice
            if isinstance(s, ast.Slice):
                opt = lambda x: self.e(x) if x else None
                return {"k": "slice", "e": self.e(n.value), "lo": opt(s.lower), "hi": opt(s.upper), "step": opt(s.step)}
            return {"k": "index", "e": self.e(n.value), "i": self.e(s)}
        if t is ast.List:
            return {"k": "list", "els": self.es(n.elts)}
        if t is ast.Tuple:
            return {"k": "tuple", "els": self.es(n.elts)}
        if t is ast.Set:
            return {"k": "set", "els": self.es(n.elts)}
        if t is ast.Dict:
            if any(k is None for k in n.keys):
                return self.other(n, "dict unpacking")
            return {"k": "dict", "keys": self.es(n.keys), "vals": self.es(n.values)}
        if t in (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp):
            self.scopes.append({})
            gens = []
            for g in n.generators:
                it = self.e(g.iter)
                self.bind(g.target, self.scopes[-1])
                gens.append({"target": self.e(g.target), "iter": it, "ifs": self.es(g.ifs)})
            kind = {ast.ListComp: "list", ast.SetComp: "set", ast.GeneratorExp: "gen", ast.DictComp: "dict"}[t]
            out = {"k": "comp", "kind": kind, "gens": gens}
            if t is ast.DictComp:
                out["elt"], out["val"] = self.e(n.key), self.e(n.value)
            else:
                out["elt"] = self.e(n.elt)
            self.scopes.pop()
            return out
        if t is ast.JoinedStr:
            parts = []
            for v in n.values:
                if isinstance(v, ast.Constant):
                    parts.append({"s": v.value})
                else:
                    spec = ""
                    if v.format_spec is not None:
                        if not all(isinstance(x, ast.Constant) for x in v.format_spec.values):
                            return self.other(n, "dynamic f-string format spec")
                        spec = "".join(x.value for x in v.format_spec.values)
                    if v.conversion == 114:
                        spec = "!r"
                    parts.append({"e": self.e(v.value), "spec": spec})
            return {"k": "fstr", "parts": parts}
        if t is ast.Lambda:
            self.scopes.append({})
            params = []
            for a in n.args.args:
                self.scopes[-1][a.arg] = self.fresh(a.arg)
                params.append(self.scopes[-1][a.arg])
            body = self.e(n.body)
            self.scopes.pop()
            return {"k": "lambda", "params": params, "body": body}
        names = {ast.Yield: "yield", ast.YieldFrom: "yield from", ast.Await: "await", ast.Starred: "star-unpacking",
                 ast.NamedExpr: "walrus assignment"}
        return self.other(n, names.get(t, t.__name__))

    # statements ------------------------------------------------------------
    def body(self, xs):
        out = []
        for s in xs:
            if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant):
                continue  # docstring
            for r in self.s(s):
                r["line"] = s.lineno
                out.append(r)
        return out

    def s(self, n):
        t = type(n)
        if t is ast.Assign:
            if len(n.targets) > 1:
                return [{"k": "assign", "target": self.e(x), "value": self.e(n.value)} for x in reversed(n.targets)] \
                    if isinstance(n.value, ast.Constant) else [self.ostmt(n, "chained assignment")]
            return [{"k": "assign", "target": self.e(n.targets[0]), "value": self.e(n.value)}]
        if t is ast.AnnAssign:
            if n.value is None:
                return []
            return [{"k": "assign", "target": self.e(n.target), "value": self.e(n.value), "ann": ann(n.annotation)}]
        if t is ast.AugAssign:
            return [{"k": "aug", "op": BIN[type(n.op)], "target": self.e(n.target), "value": self.e(n.value)}]
        if t is ast.Expr:
            return [{"k": "expr", "e": self.e(n.value)}]
        if t is ast.Return:
            return [{"k": "return", "e": self.e(n.value) if n.value else None}]
        if t is ast.If:
            return [{"k": "if", "test": self.e(n.test), "body": self.body(n.body), "orelse": self.body(n.orelse)}]
        if t in (ast.While, ast.For):
            loop = dict(k="while", test=self.e(n.test), body=self.body(n.body)) if t is ast.While else \
                dict(k="for", target=self.e(n.target), iter=self.e(n.iter), body=self.body(n.body))
            if not n.orelse:
                return [loop]
            loop["line"] = n.lineno
            label = f"'loop_{n.lineno}"
            if not label_breaks(loop["body"], label):
                return [loop, *self.body(n.orelse)]
            # `break` leaves the block that holds the loop and its else branch
            return [dict(k="if", label=label, test=dict(k="bool", v=True, line=n.lineno), body=[loop, *self.body(n.orelse)], orelse=[])]
        if t is ast.Break:
            return [{"k": "break"}]
        if t is ast.Continue:
            return [{"k": "continue"}]
        if t in (ast.Pass, ast.Import, ast.ImportFrom):
            return [{"k": "pass"}] if t is ast.Pass else []
        if t is ast.Raise:
            exc, msg, name = n.exc, None, "RuntimeError"
            if isinstance(exc, ast.Call) and isinstance(exc.func, ast.Name) and len(exc.args) <= 1:
                name, msg = exc.func.id, self.e(exc.args[0]) if exc.args else None
            elif isinstance(exc, ast.Name):
                name = exc.id
            else:
                return [self.ostmt(n, "raise of a computed exception")]
            return [{"k": "raise", "name": name, "msg": msg}]
        if t is ast.Assert:
            return [dict(k="if", line=n.lineno, test=self.e(ast.copy_location(ast.UnaryOp(ast.Not(), n.test), n.test)), orelse=[],
                         body=[dict(k="raise", line=n.lineno, name="AssertionError", msg=self.e(n.msg) if n.msg else None)])]
        if t is ast.With and len(n.items) == 1 and isinstance(n.items[0].optional_vars, ast.Name):
            it = n.items[0]
            return [{"k": "with", "e": self.e(it.context_expr), "as": it.optional_vars.id, "body": self.body(n.body)}]
        names = {ast.Try: "try/except", ast.FunctionDef: "nested function", ast.ClassDef: "nested class",
                 ast.With: "with block", ast.AsyncFor: "async for", ast.AsyncWith: "async with", ast.Global: "global",
                 ast.Nonlocal: "nonlocal", ast.Delete: "del", ast.Match: "match"}
        if t is ast.Delete and all(isinstance(x, ast.Subscript) and not isinstance(x.slice, ast.Slice) for x in n.targets):
            # `del d[k]` is `d.pop(k)` without the value, for dicts and lists alike
            return [dict(k="expr", line=n.lineno, e=dict(k="call", line=n.lineno, args=[self.e(x.slice)], kw={},
                         fn=dict(k="attr", name="pop", e=self.e(x.value), line=n.lineno))) for x in n.targets]
        return [self.ostmt(n, names.get(t, t.__name__))]

    def ostmt(self, n, what):
        kids, bodies = [], []
        for f, v in ast.iter_fields(n):
            if isinstance(v, ast.expr):
                kids.append(self.e(v))
            elif isinstance(v, list) and v and isinstance(v[0], ast.expr):
                kids += self.es(v)
            elif isinstance(v, list) and v and isinstance(v[0], ast.stmt):
                bodies.append(self.body(v))
            elif isinstance(v, list) and v and isinstance(v[0], ast.ExceptHandler):
                bodies += [self.body(h.body) for h in v]
            elif isinstance(v, list) and v and isinstance(v[0], ast.withitem):
                kids += [self.e(i.context_expr) for i in v]
        return {"k": "other", "what": what, "kids": kids, "bodies": bodies}


def func(n, cls=None):
    c = Conv()
    a = n.args
    pos = a.posonlyargs + a.args
    defaults = [None] * (len(pos) - len(a.defaults)) + list(a.defaults)
    # comprehension targets have their own scope, so only other bindings reserve a name
    comp = {id(x) for g in ast.walk(n) if isinstance(g, ast.comprehension) for x in ast.walk(g.target)}
    c.used = {x.id for x in ast.walk(n) if isinstance(x, ast.Name) and isinstance(x.ctx, ast.Store) and id(x) not in comp}
    c.used |= {p.arg for p in pos + a.kwonlyargs}
    params = [{"name": p.arg, "ann": ann(p.annotation), "def": c.e(d) if d is not None else None}
              for p, d in zip(pos + a.kwonlyargs, defaults + list(a.kw_defaults))]
    bad = "*args/**kwargs" if (a.vararg or a.kwarg) else None
    if cls and params and params[0]["name"] in ("self", "cls"):
        params = params[1:]
    body = c.body(n.body)
    start = min([n.lineno] + [d.lineno for d in n.decorator_list])
    return {"name": n.name, "cls": cls, "params": params, "ret": ann(n.returns), "body": body, "line": start,
            "endLine": n.end_lineno, "async": isinstance(n, ast.AsyncFunctionDef), "bad": bad, "reassignable": True,
            "exported": True, "decorators": [ast.unparse(d) for d in n.decorator_list]}


def module(file, source):
    m = {"file": file, "lang": "python", "funcs": [], "classes": [], "consts": [], "top": [], "main": [], "imports": [],
         "records": [], "exports": []}
    tree = ast.parse(source)
    for x in ast.walk(tree):
        if isinstance(x, ast.Import):
            m["imports"] += [{"module": a.name, "name": None, "as": a.asname or a.name.split(".")[0], "line": x.lineno}
                             for a in x.names]
        elif isinstance(x, ast.ImportFrom):
            m["imports"] += [{"module": "." * x.level + (x.module or ""), "name": a.name, "as": a.asname or a.name,
                              "line": x.lineno} for a in x.names]
    c = Conv()
    for n in tree.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            m["funcs"].append(func(n))
        elif isinstance(n, ast.ClassDef):
            methods = [func(x, n.name) for x in n.body if isinstance(x, (ast.FunctionDef, ast.AsyncFunctionDef))]
            m["classes"].append({"name": n.name, "line": n.lineno, "endLine": n.end_lineno, "methods": methods,
                                 "bases": [ast.unparse(b) for b in n.bases]})
            fields = [x for x in n.body if isinstance(x, ast.AnnAssign) and isinstance(x.target, ast.Name)]
            if any("dataclass" in ast.unparse(d) for d in n.decorator_list) and not methods \
                    and all(f.value is None for f in fields):
                m["records"].append({"name": n.name, "fields": [{"name": f.target.id, "ann": ann(f.annotation)}
                                                                for f in fields]})
        elif isinstance(n, ast.If) and "__name__" in ast.unparse(n.test):
            m["main"] = c.body(n.body)
        elif isinstance(n, (ast.Assign, ast.AnnAssign)):
            for s in c.body([n]):
                (m["consts"] if s["k"] == "assign" and s["target"]["k"] == "name" else m["top"]).append(s)
        else:
            m["top"] += c.body([n])
    return m


def main():
    sys.setrecursionlimit(10000)
    out = []
    for item in json.loads(sys.stdin.buffer.read().decode("utf-8")):
        try:
            out.append(module(item["file"], item["source"]))
        except (SyntaxError, ValueError, RecursionError) as err:
            out.append({"file": item["file"], "error": f"{type(err).__name__}: {err}"})
    sys.stdout.buffer.write(json.dumps(out).encode("utf-8"))


main()
