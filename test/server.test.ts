import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "rusteez-home-"));
process.env.RUSTEEZ_HOME = home;
const { startServer } = await import("../src/server/server.ts");
const { server, url } = await startServer(0);
after(() => { server.close(); server.closeAllConnections(); rmSync(home, { recursive: true }); });

const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ok = async (path: string, body: unknown): Promise<any> => { const r = await post(path, body), v: any = await r.json(); assert.equal(r.status, 200, v.error); return v; };
const status = (headers: Record<string, string>) => new Promise<number>((done, fail) => { const r = request(url + "/api/status", { headers }, (x) => { x.resume(); done(x.statusCode!); }); r.on("error", fail); r.end(); });

test("other websites cannot reach the API", async () => {
  assert.equal(await status({}), 200);
  assert.equal(await status({ host: "evil.example" }), 403);
  assert.equal(await status({ origin: "https://evil.example" }), 403);
  assert.equal((await fetch(url + "/api/scan", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 400);
});

test("scan, port, promote and download", async () => {
  const s = await ok("/api/scan", { source: { kind: "demo", name: "ts-search" } });
  assert.ok(s.inspection.components.length > 5 && s.cases.length > 2);
  const r = await ok("/api/rustify", { project: s.id, ids: ["search.ts::nearest"] });
  assert.equal(r.exports.length, 1);
  const p = await ok("/api/promote", { project: s.id });
  assert.ok(p.files["Cargo.toml"]);
  for (const q of ["", "&id=search.ts%3A%3Anearest"]) {
    const z = await fetch(`${url}/api/download?project=${s.id}${q}`);
    assert.equal(z.headers.get("content-type"), "application/zip");
    assert.equal(Buffer.from(await z.arrayBuffer()).subarray(0, 2).toString(), "PK");
  }
});

test("pasted code is scanned, and bad requests get a readable error", async () => {
  const s = await ok("/api/scan", { source: { kind: "files", files: [{ file: "a.ts", source: "export function add(a: number, b: number): number { return a + b; }" }] } });
  assert.equal(s.inspection.components[0].name, "add");
  for (const [path, body] of [["/api/scan", { source: { kind: "demo", name: "../src" } }], ["/api/scan", {}], ["/api/rustify", { project: "nope", ids: [] }], ["/api/rustify", { project: s.id, ids: ["x"] }]] as const) {
    const r = await post(path, body);
    assert.equal(r.status, 400);
    assert.ok((await r.json() as any).error);
  }
  assert.equal((await post("/api/constructor", {})).status, 404);
  assert.equal((await fetch(`${url}/api/source?project=${s.id}&file=../package.json`)).status, 400);
});

test("saved keys never come back to the browser", async () => {
  const v = await ok("/api/settings", { provider: "openai", openai: { apiKey: "dummy-value-1", model: "m", baseUrl: "http://localhost:1/v1" } });
  assert.equal(v.openai.hasKey, true);
  assert.doesNotMatch(JSON.stringify(v) + (await (await fetch(url + "/api/status")).text()), /dummy-value-1/);
  assert.equal((await ok("/api/settings", { openai: { clearKey: true } })).openai.hasKey, !!process.env.OPENAI_API_KEY);
  assert.equal((await post("/api/settings", { openai: { baseUrl: "file:///x" } })).status, 400);
});
