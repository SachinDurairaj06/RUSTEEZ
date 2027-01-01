// Differential tests: compile the port, load it into the original runtime and compare every result.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bindingCrate, compile, type Binding } from "../src/engine/crate.ts";
import { analyze } from "../src/engine/analyze.ts";
import { inspect } from "../src/engine/inspect.ts";
import { fromFiles, fromFolder } from "../src/engine/project.ts";
import { promote } from "../src/engine/promote.ts";
import { rustify } from "../src/engine/rustify.ts";
import { cacheDir, detectToolchain, findPython, run } from "../src/engine/toolchain.ts";
import { fnId, transpile } from "../src/engine/transpile.ts";

const fixtures = join(import.meta.dirname, "fixtures"), tc = await detectToolchain();
const skip = tc.canLink ? false : tc.note;

async function build(ext: "py" | "ts", name: string, kind: Binding, refused: string[]) {
  const files = ["kernels", "idioms"].map((f) => ({ file: `${f}.${ext}`, source: readFileSync(join(fixtures, `${f}.${ext}`), "utf8") }));
  const p = await fromFiles(files), ids = p.modules.flatMap((m) => m.funcs.map((f) => fnId(m.file, f)));
  const t = transpile(p.modules), c = bindingCrate(t, p.modules, ids, name);
  assert.deepEqual([...c.blocked].map(([id]) => id.split("::")[1]).sort(), refused.sort(), JSON.stringify([...c.blocked], null, 1));
  const r = await compile(name, c.files, "build");
  assert.equal(r.status, "ok", r.output);
  const dir = join(cacheDir(), "artifacts", `${name}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const lib = process.platform === "win32" ? `${name}.dll` : process.platform === "darwin" ? `lib${name}.dylib` : `lib${name}.so`;
  copyFileSync(join(cacheDir(), "target", "release", lib), join(dir, name + (kind === "napi" ? ".node" : process.platform === "win32" ? ".pyd" : ".so")));
  return dir;
}

test("Python kernels return what Python returns, errors included", { skip: skip || (!tc.python && "Python 3.9+ is not installed") }, async () => {
  const dir = await build("py", "rz_diff_py", "pyo3", ["primes", "table"]);
  const r = await run((await findPython())!, [join(fixtures, "check.py"), "rz_diff_py"], { env: { PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.missing, [], "every function has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 250, `${out.calls} calls`);
});

test("TypeScript kernels return what Node returns, errors included", { skip }, async () => {
  const dir = await build("ts", "rz_diff_js", "napi", ["quicksort", "anagrams", "range", "findUser2", "mergeSorted", "twoSum", "bfs"]);
  const r = await run(process.execPath, [join(fixtures, "check.ts"), join(dir, "rz_diff_js.node")], { env: { NODE_NO_WARNINGS: "1" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.missing, [], "every function has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 120, `${out.calls} calls`);
});

for (const demo of ["ml-pipeline", "log-analytics", "ts-search", "access-report"]) {
  test(`${demo}: the promoted project and the crate of all portable components compile`, { skip: tc.cargo ? false : tc.note }, async () => {
    const { modules } = await fromFolder(join(import.meta.dirname, "../demos", demo)), p = await promote(modules, demo);
    const whole = await compile(`rz_all_${p.name}`, p.files, "check");
    assert.equal(whole.status, "ok", whole.output);
    const ids = inspect(modules, analyze(modules), transpile(modules)).components.filter((c) => c.portable).map((c) => c.id);
    for (const ext of [".py", ".ts"]) {
      const mine = ids.filter((i) => i.split("::")[0].endsWith(ext));
      if (!mine.length) continue;
      const r = await rustify(modules, mine), c = await compile(`rz_ffi_${p.name}`, r.files, "check");
      assert.deepEqual(r.blocked, []);
      assert.equal(c.status, "ok", c.output);
    }
  });
}
