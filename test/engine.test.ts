import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { analyze } from "../src/engine/analyze.ts";
import { readCases } from "../src/engine/bench.ts";
import { inspect } from "../src/engine/inspect.ts";
import { fromFiles, fromFolder, fromGit } from "../src/engine/project.ts";
import { promote } from "../src/engine/promote.ts";
import { rustify } from "../src/engine/rustify.ts";
import { findPython } from "../src/engine/toolchain.ts";
import { transpile } from "../src/engine/transpile.ts";
import { zip } from "../src/zip.ts";

const demos = join(import.meta.dirname, "../demos"), skip = !(await findPython()) && "Python 3.9+ is not installed";
const scan = async (file: string, source: string) => {
  const { modules } = await fromFiles([{ file, source }]), reports = analyze(modules);
  return { modules, reports, components: inspect(modules, reports, transpile(modules)).components };
};
const port = async (file: string, source: string, name: string) => rustify((await fromFiles([{ file, source }])).modules, [`${file}::${name}`]);

test("nested Python loops are critical, and the finding points at the inner loop", { skip }, async () => {
  const { components, reports } = await scan("m.py", "def mul(a: list[list[float]], b: list[list[float]]) -> float:\n    s = 0.0\n    for i in range(len(a)):\n        for j in range(len(b)):\n            for k in range(len(b)):\n                s += a[i][k] * b[k][j]\n    return s\n");
  assert.equal(components[0].priority, "CRITICAL");
  assert.equal(reports[0].complexity, "O(n³)");
  assert.ok(reports[0].findings.some((f) => f.line === 5));
});

test("I/O and native calls stay in the original", { skip }, async () => {
  const { components } = await scan("m.py", "import sqlite3\nimport numpy as np\ndef save(rows: list[int]) -> None:\n    db = sqlite3.connect('x')\n    for r in rows:\n        db.execute('insert', (r,))\n\ndef dot(a, b):\n    return np.dot(a, b)\n");
  for (const c of components) { assert.equal(c.priority, "KEEP IN ORIGINAL", c.name); assert.equal(c.speedup, null); }
});

test("every component of every demo has a category, a rationale and a score", { skip }, async () => {
  for (const d of ["ml-pipeline", "log-analytics", "ts-search", "access-report"]) {
    const { modules } = await fromFolder(join(demos, d)), { components } = inspect(modules, analyze(modules), transpile(modules));
    assert.ok(components.length > 5, d);
    for (const c of components) { assert.ok(c.category && c.rationale, c.id); assert.ok(c.severity >= 0 && c.severity <= 100, c.id); }
    const ids = new Set(components.map((c) => c.id));
    for (const c of readCases(join(demos, d))) if (c.function) assert.ok(ids.has(`${c.file}::${c.function}`), `${d}: ${c.name}`);
  }
});

test("string building becomes one String", { skip }, async () => {
  const r = await port("s.py", "def up(s: str) -> str:\n    out = []\n    for c in s:\n        out.append(c.upper())\n    return ''.join(out)\n", "up");
  assert.deepEqual(r.exports.length, 1);
  assert.match(r.rust, /String::/);
  assert.doesNotMatch(r.rust, /Vec<String>/);
});

test("code without an exact translation is refused with a line and a reason", { skip }, async () => {
  const r = await port("e.py", "def f(s: str) -> int:\n    x = 1\n    return eval(s)\n", "f");
  assert.equal(r.exports.length, 0);
  assert.equal(r.blocked.length, 1);
  assert.equal(r.blocked[0].line, 3);
  assert.ok(r.blocked[0].reason);
});

test("generated patches apply with git", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rusteez-test-"));
  try {
    for (const [demo, id] of [["ml-pipeline", "features.py::cosine_matrix"], ["ts-search", "search.ts::nearest"]]) {
      const { modules } = await fromFolder(join(demos, demo)), r = await rustify(modules, [id]), file = id.split("::")[0];
      writeFileSync(join(dir, file), readFileSync(join(demos, demo, file)));
      writeFileSync(join(dir, "x.patch"), r.patches[0].diff);
      execFileSync("git", ["apply", "x.patch"], { cwd: dir });
      assert.match(readFileSync(join(dir, file), "utf8"), /RUSTEEZ/);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test("promotion scores a portable program 100 and a PyTorch pipeline lower", { skip }, async () => {
  const score = async (d: string) => promote((await fromFolder(join(demos, d))).modules, d);
  const whole = await score("access-report"), ml = await score("ml-pipeline");
  assert.equal(whole.score, 100);
  for (const f of ["Cargo.toml", "src/main.rs", "src/lib.rs", "README_MIGRATION.md"]) assert.ok(whole.files[f], f);
  assert.ok(ml.score < 100);
  assert.ok(ml.deps.some((d) => d.module.startsWith("torch")));
});

test("bad sources are rejected", async () => {
  await assert.rejects(fromFolder(join(demos, "missing")));
  for (const u of ["file:///etc", "ext::sh -c id", "--upload-pack=x", "https://user:pw@example.com/x"]) await assert.rejects(fromGit(u), u);
  for (const file of ["../x.ts", "/x.ts", "C:\\x.ts", "a/../../x.ts"]) assert.throws(() => fromFiles([{ file, source: "export const a = 1;" }]), /Unsupported file name/, file);
});

test("a syntax error is reported for its file and does not stop the scan", async () => {
  const { modules } = await fromFiles([{ file: "bad.ts", source: "function (" }, { file: "ok.ts", source: "export function f(a: number): number { return a + 1; }" }]);
  assert.ok(modules.find((m) => m.file === "bad.ts")?.error);
  assert.equal(modules.find((m) => m.file === "ok.ts")?.funcs.length, 1);
});

test("zip archives open in another implementation", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rusteez-test-"));
  try {
    writeFileSync(join(dir, "a.zip"), zip({ "a/b.txt": "hi", "é.txt": "ü" }));
    const out = execFileSync((await findPython())!, ["-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(ascii([(n,z.read(n).decode()) for n in z.namelist()]))", join(dir, "a.zip")], { encoding: "utf8" });
    assert.equal(out.trim(), "[('a/b.txt', 'hi'), ('\\xe9.txt', '\\xfc')]");
  } finally { rmSync(dir, { recursive: true }); }
});

test("odd code is refused, never a crash", { skip }, async () => {
  const { modules } = await fromFiles([
    { file: "a.py", source: "x = x\ndef f() -> int:\n    return x\ndef g(a: list[int]) -> int:\n    return sum(zip(*a))\ndef h(s: str) -> str:\n    return s.replace()\n" },
    { file: "b.js", source: "export function f(a) { return Object.entries(); }\nexport function g() { return [].map(); }" },
    { file: "c.js", source: "const [a, b] = 'x=y'.split('=');\nif (b === undefined) console.log(a);\nexport function k(v) { return v.missing(); }" },
  ]);
  const t = transpile(modules);
  assert.equal(t.ported.length, 0);
  for (const b of t.failed.values()) assert.doesNotMatch(b.reason, /internal error/);
});

test("files with the same name get their own Rust modules, and test code is left out", { skip }, async () => {
  const f = (n: number) => `def f(x: int) -> int:\n    return x + ${n}\n`;
  const p = await promote((await fromFiles([{ file: "a/util.py", source: f(1) }, { file: "b/util.py", source: f(2) }, { file: "c/__init__.py", source: f(3) }, { file: "tests/test_a.py", source: f(4) }])).modules, "x");
  assert.equal(p.ported.length, 3);
  assert.ok(p.files["src/util.rs"] && p.files["src/b_util.rs"] && p.files["src/c.rs"]);
});
