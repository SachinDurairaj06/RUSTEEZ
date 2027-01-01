// Differential tests: compile the port, load it into the original runtime and compare every result.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bindingCrate, compile, type Binding } from "../src/engine/crate.ts";
import { fromFolder } from "../src/engine/project.ts";
import { cacheDir, detectToolchain, findPython, run } from "../src/engine/toolchain.ts";
import { fnId, transpile } from "../src/engine/transpile.ts";

const fixtures = join(import.meta.dirname, "fixtures"), tc = await detectToolchain();
const skip = tc.canLink ? false : tc.note;

async function build(file: string, name: string, kind: Binding) {
  const p = await fromFolder(join(fixtures, file)), ids = p.modules[0].funcs.map((f) => fnId(file, f));
  const t = transpile(p.modules), c = bindingCrate(t, p.modules, ids, name);
  assert.deepEqual([...c.blocked], [], "every kernel ports");
  const r = await compile(name, c.files, "build");
  assert.equal(r.status, "ok", r.output);
  const dir = join(cacheDir(), "artifacts", `${name}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const lib = process.platform === "win32" ? `${name}.dll` : process.platform === "darwin" ? `lib${name}.dylib` : `lib${name}.so`;
  copyFileSync(join(cacheDir(), "target", "release", lib), join(dir, name + (kind === "napi" ? ".node" : process.platform === "win32" ? ".pyd" : ".so")));
  return dir;
}

test("Python kernels return what Python returns, errors included", { skip: skip || (!tc.python && "Python 3.9+ is not installed") }, async () => {
  const dir = await build("kernels.py", "rz_diff_py", "pyo3");
  const r = await run((await findPython())!, [join(fixtures, "check.py"), "rz_diff_py"], { env: { PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.missing, [], "every kernel has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 250, `${out.calls} calls`);
});

test("TypeScript kernels return what Node returns, errors included", { skip }, async () => {
  const dir = await build("kernels.ts", "rz_diff_js", "napi");
  const r = await run(process.execPath, [join(fixtures, "check.ts"), join(dir, "rz_diff_js.node")], { env: { NODE_NO_WARNINGS: "1" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.missing, [], "every kernel has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 120, `${out.calls} calls`);
});
