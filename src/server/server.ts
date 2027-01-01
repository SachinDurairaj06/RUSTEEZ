// Local web Studio: a JSON API plus the built single-page app. Listens on 127.0.0.1 only.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { analyze, type FnReport } from "../engine/analyze.ts";
import { SPEC, readCases, runBench, type BenchCase } from "../engine/bench.ts";
import { compile, type Files } from "../engine/crate.ts";
import { inspect, type Inspection } from "../engine/inspect.ts";
import { aiRustify, testProvider } from "../engine/llm.ts";
import { UserError, fromFiles, fromFolder, fromGit, type Project } from "../engine/project.ts";
import { promote, type Promotion } from "../engine/promote.ts";
import { rustify } from "../engine/rustify.ts";
import { cacheDir, detectToolchain } from "../engine/toolchain.ts";
import { transpile } from "../engine/transpile.ts";
import { drift, verify } from "../engine/verify.ts";
import { loadSettings, publicSettings, saveSettings } from "../settings.ts";
import { zip } from "../zip.ts";

const PKG = resolve(import.meta.dirname, "../.."), WEB = join(PKG, "dist", "web");
export const DEMOS = ["ml-pipeline", "log-analytics", "ts-search", "access-report"];
export const demoPath = (name: string): string => join(PKG, "demos", name);
export const VERSION: string = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version;

interface Entry { p: Project; reports: FnReport[]; inspection: Inspection; promotion?: Promise<Promotion> }
const entries = new Map<string, Entry>();

export function open(p: Project): Entry {
  const reports = analyze(p.modules), e: Entry = { p, reports, inspection: inspect(p.modules, reports, transpile(p.modules)) };
  entries.delete(p.id);
  entries.set(p.id, e);
  if (entries.size > 12) entries.delete(entries.keys().next().value!);
  return e;
}
function entry(id: unknown): Entry {
  const e = typeof id === "string" ? entries.get(id) : undefined;
  if (!e) throw new UserError("That scan is no longer loaded. Scan the project again.");
  return e;
}
const promotion = (e: Entry) => e.promotion ??= promote(e.p.modules, e.p.name);

export function summary(e: Entry) {
  const { p, reports, inspection } = e;
  return {
    id: p.id, name: p.name, origin: p.origin, source: p.source, skipped: p.skipped,
    files: p.modules.map((m) => ({ file: m.file, lang: m.lang, loc: m.source.split("\n").length, error: m.error ?? null, imports: [...new Set(m.imports.map((i) => i.module))] })),
    inspection, reports, cases: cases(p), canBench: p.origin !== "git",
  };
}
function cases(p: Project): BenchCase[] { return p.root ? readCases(p.root) : []; }

/** The folder a benchmark runs in. Pasted code is written to the cache first; cloned code never runs. */
function benchRoot(p: Project): string {
  if (p.origin === "git") throw new UserError("Cloned repositories are analyzed but never run. Clone it yourself and scan the folder to benchmark it.");
  if (p.root) return p.root;
  const dir = join(cacheDir(), "pasted", p.id);
  for (const f of p.files) { const to = join(dir, f.file); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, f.source); }
  return dir;
}

async function load(src: any): Promise<Project> {
  switch (src?.kind) {
    case "demo": if (!DEMOS.includes(src.name)) throw new UserError("Unknown demo."); return fromFolder(demoPath(src.name), "demo");
    case "folder": if (typeof src.path !== "string" || !src.path.trim()) throw new UserError("Enter a folder path."); return fromFolder(src.path.trim().replace(/^"(.*)"$/, "$1"));
    case "git": return fromGit(String(src.url ?? "").trim());
    case "files": {
      if (!Array.isArray(src.files) || !src.files.every((f: any) => typeof f?.file === "string" && typeof f.source === "string")) throw new UserError("Send files as { file, source }.");
      return fromFiles(src.files, typeof src.name === "string" && src.name ? src.name : undefined);
    }
  }
  throw new UserError("Unknown source.");
}

/** Component ids (a class stands for its methods) that exist in the project. */
function pick(e: Entry, ids: unknown): string[] {
  const list = Array.isArray(ids) ? ids.filter((i) => e.inspection.components.some((c) => c.id === i)) : [];
  if (!list.length) throw new UserError("Choose a component first.");
  return list;
}

let queue: Promise<unknown> = Promise.resolve();
/** One benchmark at a time, so that runs do not disturb each other. */
function exclusive<T>(f: () => Promise<T>): Promise<T> { const r = queue.then(f, f); queue = r.catch(() => {}); return r; }

type Handler = (body: any, log: (m: unknown) => void) => Promise<unknown>;
const POST: Record<string, Handler> = {
  "/api/scan": async (b) => summary(open(await load(b.source))),
  "/api/rustify": async (b) => { const e = entry(b.project); return rustify(e.p.modules, pick(e, b.ids)); },
  "/api/promote": async (b) => promotion(entry(b.project)),
  "/api/drift": async (b) => drift(entry(b.project).p.modules, b.manifest),
  "/api/settings": async (b) => { try { return publicSettings(saveSettings(b)); } catch (e: any) { throw new UserError(e.message); } },
  "/api/settings/test": async () => ({ message: await testProvider(loadSettings()) }),
  "/api/toolchain": async () => detectToolchain(true),
};
/** Slow calls answer with one JSON object per line: { log } while working, then { result } or { error }. */
const STREAM: Record<string, Handler> = {
  "/api/check": async (b, log) => {
    const e = entry(b.project);
    log("Running cargo check");
    if (b.promote) { const p = await promotion(e); return compile(p.name, p.files, "check"); }
    const r = await rustify(e.p.modules, pick(e, b.ids));
    if (!r.exports.length) throw new UserError("Nothing was ported, so there is nothing to compile.");
    return compile(r.crate, r.files, "check");
  },
  "/api/ai": async (b, log) => {
    const e = entry(b.project), ids = pick(e, b.ids);
    return aiRustify(loadSettings(), e.p.modules, ids, ids.flatMap((i) => e.inspection.components.find((c) => c.id === i)?.blocker ?? []), log);
  },
  "/api/verify": async (b, log) => {
    const e = entry(b.project), [id] = pick(e, [b.id]), root = benchRoot(e.p);
    return exclusive(() => verify(root, e.p.modules, id, VERSION, log));
  },
  "/api/bench": async (b, log) => {
    const e = entry(b.project), root = benchRoot(e.p), known = cases(e.p).find((c) => c.name === b.case);
    let c = known;
    if (!c) {
      const u = b.custom;
      if (typeof u?.file !== "string" || typeof u.function !== "string" || typeof u.setup !== "string" || !u.setup.trim()) throw new UserError(`Choose a case from ${SPEC}, or enter a function and its arguments.`);
      c = { name: `${u.function}(${u.setup.slice(0, 40)})`, file: u.file, function: u.function, setup: u.setup };
    }
    log("Waiting for the previous benchmark");
    return exclusive(() => runBench(root, e.p.modules, c, log));
  },
};
const GET: Record<string, (q: URLSearchParams) => Promise<unknown>> = {
  "/api/status": async () => ({ version: VERSION, toolchain: await detectToolchain(), settings: publicSettings(loadSettings()), demos: DEMOS.map((d) => { const s = JSON.parse(readFileSync(join(demoPath(d), SPEC), "utf8")); return { name: d, title: s.title, description: s.description, cases: s.cases.length }; }) }),
  "/api/source": async (q) => { const m = entry(q.get("project")).p.modules.find((x) => x.file === q.get("file")); if (!m) throw new UserError("No such file."); return { file: m.file, source: m.source }; },
};

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png" };
const HEADERS = {
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
};

async function body(req: IncomingMessage): Promise<any> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new UserError("Send JSON.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 24 * 1024 * 1024) throw new UserError("That upload is larger than 24 MB."); chunks.push(c); }
  try { const v = JSON.parse(Buffer.concat(chunks).toString()); if (v && typeof v === "object") return v; } catch { /* below */ }
  throw new UserError("That is not valid JSON.");
}

async function handle(req: IncomingMessage, res: ServerResponse, port: () => number): Promise<void> {
  const json = (code: number, v: unknown) => { res.writeHead(code, { ...HEADERS, "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(v)); };
  // Other websites must not reach this server: reject rebound host names and foreign origins.
  const hosts = [`127.0.0.1:${port()}`, `localhost:${port()}`, `[::1]:${port()}`];
  if (!hosts.includes(req.headers.host ?? "") || (req.headers.origin && !hosts.some((h) => req.headers.origin === `http://${h}`))) return json(403, { error: "This server only answers its own page." });
  const url = new URL(req.url ?? "/", "http://localhost"), path = url.pathname;
  const message = (e: any) => { if (!(e instanceof UserError)) console.error(`${path}:`, e); return String(e?.message ?? e); };
  const own = <T>(o: Record<string, T>): T | undefined => Object.hasOwn(o, path) ? o[path] : undefined;
  try {
    if (req.method === "POST") {
      const stream = own(STREAM), plain = own(POST);
      if (!stream && !plain) return json(404, { error: "Not found" });
      const b = await body(req);
      if (plain) return json(200, await plain(b, () => {}));
      res.writeHead(200, { ...HEADERS, "content-type": "application/x-ndjson", "cache-control": "no-store" });
      const line = (v: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(v) + "\n"); };
      try { line({ result: await stream!(b, (m) => line({ log: m })) }); } catch (e) { line({ error: message(e) }); }
      return void res.end();
    }
    if (req.method !== "GET" && req.method !== "HEAD") return json(405, { error: "Method not allowed" });
    if (path === "/api/download") {
      const e = entry(url.searchParams.get("project")), ids = url.searchParams.getAll("id");
      let name: string, files: Files;
      if (ids.length) {
        const r = await rustify(e.p.modules, pick(e, ids));
        if (!r.exports.length) throw new UserError("Nothing was ported, so there is nothing to download.");
        name = r.crate; files = { ...Object.fromEntries(Object.entries(r.files).map(([k, v]) => [`${r.crate}/${k}`, v])), ...Object.fromEntries(r.patches.map((x) => [`${x.file.replace(/\//g, "__")}.patch`, x.diff])) };
      } else { const p = await promotion(e); name = p.name; files = Object.fromEntries(Object.entries(p.files).map(([k, v]) => [`${p.name}/${k}`, v])); }
      res.writeHead(200, { ...HEADERS, "content-type": "application/zip", "content-disposition": `attachment; filename="${name.replace(/[^\w-]/g, "_")}.zip"` });
      return void res.end(zip(files));
    }
    const get = own(GET);
    if (get) return json(200, await get(url.searchParams));
    if (path.startsWith("/api/")) return json(404, { error: "Not found" });
    let file = resolve(WEB, "." + decodeURIComponent(path));
    if (!file.startsWith(WEB + sep) || !existsSync(file) || !extname(file)) file = join(WEB, "index.html");
    if (!existsSync(file)) return json(503, { error: "The web app is not built. Run `npm run build`." });
    res.writeHead(200, { ...HEADERS, "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": file.includes(`${sep}assets${sep}`) ? "max-age=31536000, immutable" : "no-cache" });
    res.end(readFileSync(file));
  } catch (e) {
    const text = message(e);
    if (res.headersSent) res.end(); else json(e instanceof UserError ? 400 : 500, { error: text });
  }
}

export function startServer(port: number): Promise<{ server: Server; url: string }> {
  return new Promise((done, fail) => {
    const server = createServer((req, res) => void handle(req, res, () => (server.address() as any).port));
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => done({ server, url: `http://127.0.0.1:${(server.address() as any).port}` }));
  });
}
