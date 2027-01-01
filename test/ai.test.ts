// The AI engine against a stand-in for an OpenAI-compatible server and for Ollama. No key, no network.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { aiRustify, testProvider } from "../src/engine/llm.ts";
import { fromFiles } from "../src/engine/project.ts";
import { detectToolchain } from "../src/engine/toolchain.ts";
import { loadSettings } from "../src/settings.ts";

const lib = (body: string) => `use pyo3::prelude::*;\n#[pyfunction]\nfn halve(x: i64) -> i64 { ${body} }\n#[pymodule]\nfn rusteez_ai(m: &Bound<'_, PyModule>) -> PyResult<()> { m.add_function(wrap_pyfunction!(halve, m)?) }\n`;
const tc = await detectToolchain();

test("an answer that does not compile goes back with the compiler errors, and unsafe dependencies are dropped", { skip: tc.cargo && tc.python ? false : "needs cargo and Python" }, async (t) => {
  const asked: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => raw += d).on("end", () => {
      if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "stand-in" }], models: [{ name: "stand-in:latest" }] }));
      asked.push({ url: req.url, auth: req.headers.authorization, ...JSON.parse(raw) });
      const content = JSON.stringify({ dependencies: ['evil = { git = "https://example.com/x" }', "[profile.release]"], lib_rs: lib(asked.length % 2 ? "x / missing" : "x.div_euclid(2)"), notes: ["a note"] });
      res.end(JSON.stringify(req.url!.startsWith("/v1") ? { choices: [{ message: { content } }] } : { message: { content } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, defaults = loadSettings();
  const { modules } = await fromFiles([{ file: "a.py", source: "def halve(x: int) -> int:\n    return x // 2\n" }]);
  for (const s of [
    { ...defaults, provider: "openai" as const, openai: { ...defaults.openai, apiKey: "test-only", baseUrl: `${base}/v1`, model: "stand-in" } },
    { ...defaults, provider: "ollama" as const, ollama: { ...defaults.ollama, baseUrl: base, model: "stand-in" } },
  ]) {
    asked.length = 0;
    assert.match(await testProvider(s), /^Connected\. stand-in is available/);
    const r = await aiRustify(s, modules, ["a.py::halve"], ["line 2: example"]);
    assert.equal(r.check.status, "ok", r.check.output);
    assert.equal(asked.length, 2);
    assert.match(asked[1].messages.at(-1).content, /cannot find value `missing`/);
    assert.ok(!/evil|profile\.release\]\n[^]*profile\.release/.test(r.files["Cargo.toml"]), r.files["Cargo.toml"]);
    assert.ok(r.notes.includes("a note"));
  }
});
