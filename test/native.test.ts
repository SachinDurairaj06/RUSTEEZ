// Differential tests: compile the port, load it into the original runtime and compare every result.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { compare, drift, fuzzTypes, verify } from "../src/engine/verify.ts";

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
  return { dir, files: p.modules, t, name, exports: c.exports };
}

/** No generated input may make a port return something the original did not. */
async function fuzzAll(py: boolean, dir: string, b: Omit<Awaited<ReturnType<typeof build>>, "dir">): Promise<void> {
  const todo = [...b.exports], bad: unknown[] = [];
  let same = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let f; (f = todo.pop());) {
      const r = await compare(py, fixtures, { file: f.file, function: f.name, artifact: dir, crate: b.name, seed: Number(process.env.RUSTEEZ_FUZZ_SEED ?? 7), types: fuzzTypes(f, b.files.find((m) => m.file === f!.file)!), records: b.t.records }, 150, 3);
      same += r.outcomes.filter((o) => o === "same").length;
      bad.push(...r.examples.filter((e) => e.outcome === "differs").map((e) => ({ name: f!.name, ...e })));
    }
  }));
  assert.deepEqual(bad, []);
  assert.ok(same > 3000, `${same} equal results`);
}

test("Python kernels return what Python returns, errors included", { skip: skip || (!tc.python && "Python 3.9+ is not installed") }, async () => {
  const { dir, ...b } = await build("py", "rz_diff_py", "pyo3", ["primes", "table"]);
  const r = await run((await findPython())!, [join(fixtures, "check.py"), "rz_diff_py"], { env: { PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.missing, [], "every function has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 250, `${out.calls} calls`);
  await fuzzAll(true, dir, b);
});

test("TypeScript kernels return what Node returns, errors included", { skip }, async () => {
  const { dir, ...b } = await build("ts", "rz_diff_js", "napi", ["quicksort", "anagrams", "range", "findUser2", "mergeSorted", "twoSum", "bfs"]);
  const r = await run(process.execPath, [join(fixtures, "check.ts"), join(dir, "rz_diff_js.node")], { env: { NODE_NO_WARNINGS: "1" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.missing, [], "every function has cases");
  assert.deepEqual(out.bad, []);
  assert.ok(out.calls > 120, `${out.calls} calls`);
  await fuzzAll(false, dir, b);
});

test("verification records its evidence, catches a wrong port and notices changed source", { skip: skip || (!tc.python && "Python 3.9+ is not installed") }, async () => {
  const source = "def add(a: int, b: int) -> int:\n    return a + b\n", dir = mkdtempSync(join(tmpdir(), "rusteez-test-"));
  try {
    writeFileSync(join(dir, "m.py"), source);
    const { modules } = await fromFolder(dir), e = await verify(dir, modules, "m.py::add", "test", undefined, 60, 5);
    assert.equal(e.verdict, "verified", e.summary);
    assert.equal(e.counts.same, 60);
    assert.ok(e.forbidsUnsafe.includes("src/m.rs") && e.forbidsUnsafe.includes("src/rt.rs"));
    assert.ok(e.manifest.dependencies.every((d) => /^[0-9a-f]{64}$/.test(d.checksum ?? "")) && e.manifest.dependencies.length > 3);
    assert.deepEqual(drift(modules, e.manifest), [{ file: "m.py", state: "unchanged" }]);

    // the original now answers differently from the library that was built before
    writeFileSync(join(dir, "m.py"), source.replace("a + b", "a + b if a < 3 else a - b"));
    const again = await fromFolder(dir), lib = Object.keys(e.manifest.generated).length && join(cacheDir(), "artifacts");
    assert.deepEqual(drift(again.modules, e.manifest), [{ file: "m.py", state: "changed" }]);
    const k = readdirSync(lib as string).filter((d) => existsSync(join(lib as string, d, e.manifest.binary.name))).map((d) => join(lib as string, d)).find((d) => createHash("sha256").update(readFileSync(join(d, e.manifest.binary.name))).digest("hex") === e.manifest.binary.sha256)!;
    const r = await compare(true, dir, { file: "m.py", function: "add", artifact: k, crate: e.manifest.binary.name.split(".")[0], seed: 1, types: [{ t: "int" }, { t: "int" }], records: [] }, 60, 5);
    assert.ok(r.outcomes.includes("differs") && r.examples[0].args, "a wrong port has to be reported with its input");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const demo of ["ml-pipeline", "log-analytics", "ts-search", "access-report"]) {
  test(`${demo}: the promoted project and the crate of all portable components compile`, { skip: tc.cargo ? false : tc.note }, async () => {
    const { modules } = await fromFolder(join(import.meta.dirname, "../demos", demo)), p = await promote(modules, demo);
    const whole = await compile(`rz_all_${p.name}`, p.files, "check");
    assert.equal(whole.status, "ok", whole.output);
    assert.equal(whole.output, "", "generated code compiles without warnings");
    const ids = inspect(modules, analyze(modules), transpile(modules)).components.filter((c) => c.portable).map((c) => c.id);
    for (const ext of [".py", ".ts"]) {
      const mine = ids.filter((i) => i.split("::")[0].endsWith(ext));
      if (!mine.length) continue;
      const r = await rustify(modules, mine), c = await compile(`rz_ffi_${p.name}`, r.files, "check");
      assert.deepEqual(r.blocked, []);
      assert.equal(c.status, "ok", c.output);
      assert.equal(c.output, "", "generated code compiles without warnings");
    }
  });
}
