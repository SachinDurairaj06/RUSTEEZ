// Source files -> Module IR, whatever the language.
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Func, Module } from "./ir.ts";
import { parseJs } from "./js_ast.ts";
import { snake } from "./types.ts";
import { findPython } from "./toolchain.ts";

export interface SourceFile { file: string; source: string }
export const TEST_RE = /(^|\/)(tests?|__tests__)\/|(^|\/)(test_[^/]*|conftest)\.py$|[._](test|spec)\.[cm]?[jt]sx?$|_test\.py$/;
export const SOURCE_RE = /\.(py|[cm]?[jt]sx?)$/;

export async function parseFiles(files: SourceFile[]): Promise<Module[]> {
  const py = files.filter((f) => f.file.endsWith(".py"));
  const js = files.filter((f) => !f.file.endsWith(".py") && SOURCE_RE.test(f.file)).map((f) => parseJs(f.file, f.source));
  const mods = [...(py.length ? await parsePython(py) : []), ...js].sort((a, b) => a.file < b.file ? -1 : 1);
  const taken = new Set(["lib", "main", "rt", "records"]);
  for (const m of mods) {
    const path = m.file.replace(/\.\w+$/, "").split("/").filter((p, i) => i === 0 || p !== "__init__");
    let n = 1, name = snake(path.at(-1)!);
    while (taken.has(name)) name = ++n <= path.length ? snake(path.slice(-n).join("_")) : `${name.replace(/_\d+$/, "")}_${n}`;
    taken.add(m.rust = name);
    m.funcs = lastDefs(m.funcs); for (const c of m.classes) c.methods = lastDefs(c.methods);
  }
  return mods;
}

/** A later definition replaces an earlier one, as with `@overload` stubs and property setters. */
const lastDefs = (fs: Func[]): Func[] => [...new Map(fs.map((f) => [f.name, f])).values()];

async function parsePython(files: SourceFile[]): Promise<Module[]> {
  const python = await findPython();
  if (!python) throw new Error("Python 3.9+ is needed to parse .py files, and none was found on PATH. Install it, or set RUSTEEZ_PYTHON.");
  const out = await new Promise<string>((resolve, reject) => {
    // -I: never import anything from the analyzed project.
    const p = spawn(python, ["-I", join(import.meta.dirname, "py_ast.py")], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d) => chunks.push(d));
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject);
    p.stdin.on("error", () => {}); // a crash closes the pipe early; "close" reports it
    p.on("close", (code) => code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error(`Python parser failed: ${err.trim().split("\n").at(-1)}`)));
    p.stdin.end(JSON.stringify(files));
  });
  const empty = { lang: "python" as const, rust: "", funcs: [], classes: [], consts: [], top: [], main: [], imports: [], records: [] };
  return (JSON.parse(out) as Module[]).map((m, i) => ({ ...empty, ...m, source: files[i].source }));
}
