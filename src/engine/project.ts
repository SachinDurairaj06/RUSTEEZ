// Load source from a folder, a Git URL, uploaded files or pasted text.
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { SOURCE_RE, parseFiles, type SourceFile } from "./parse.ts";
import { cacheDir, run } from "./toolchain.ts";
import type { Module } from "./ir.ts";

const SKIP = new Set(["node_modules", "dist", "build", "target", "venv", "env", "site-packages", "__pycache__", "vendor", "coverage", "out"]);
const MAX_FILES = 1500, MAX_BYTES = 512 * 1024;

export type Origin = "demo" | "folder" | "git" | "upload";
export interface Project { id: string; name: string; origin: Origin; root: string | null; source: string; files: SourceFile[]; modules: Module[]; skipped: number }

export class UserError extends Error {}

export function readFolder(root: string): { files: SourceFile[]; skipped: number } {
  const files: SourceFile[] = [];
  let skipped = 0;
  const go = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) go(p); continue; }
      if (!SOURCE_RE.test(e.name) || /\.(min\.js|d\.[cm]?ts)$/.test(e.name)) continue;
      if (files.length >= MAX_FILES || lstatSync(p).size > MAX_BYTES) { skipped++; continue; }
      files.push({ file: relative(root, p).replace(/\\/g, "/"), source: readFileSync(p, "utf8") });
    }
  };
  go(root);
  return { files, skipped };
}

async function make(name: string, origin: Origin, root: string | null, source: string, files: SourceFile[], skipped = 0): Promise<Project> {
  if (!files.length) throw new UserError("No Python, JavaScript or TypeScript files found there.");
  const id = createHash("sha256").update(origin + source + files.map((f) => f.file + "\0" + f.source).join("\0")).digest("hex").slice(0, 12);
  return { id, name, origin, root, source, files, modules: await parseFiles(files), skipped };
}

export async function fromFolder(path: string, origin: Origin = "folder"): Promise<Project> {
  const root = resolve(path);
  if (!existsSync(root)) throw new UserError(`No such path: ${root}`);
  if (lstatSync(root).isFile()) {
    if (!SOURCE_RE.test(root)) throw new UserError("That file is not Python, JavaScript or TypeScript.");
    const file = basename(root);
    return make(file, origin, resolve(root, ".."), root, [{ file, source: readFileSync(root, "utf8") }]);
  }
  const real = realpathSync(root), { files, skipped } = readFolder(real);
  return make(basename(real), origin, real, real, files, skipped);
}

export function fromFiles(files: SourceFile[], name = "pasted code"): Promise<Project> {
  for (const f of files) if (!SOURCE_RE.test(f.file) || /(^|\/)\.\.(\/|$)|^\/|\\|:/.test(f.file)) throw new UserError(`Unsupported file name: ${f.file}`);
  return make(name, "upload", null, name, files);
}

export async function fromGit(url: string): Promise<Project> {
  if (!/^https:\/\/[\w.-]+\/[\w./~-]+$/.test(url)) throw new UserError("Use an https:// Git URL without credentials, such as https://github.com/owner/repo.");
  const dir = mkdtempSync(join(cacheDir(), "git-"));
  try {
    const r = await run("git", ["-c", "core.symlinks=false", "-c", "core.hooksPath=/dev/null", "-c", "core.longpaths=true", "clone", "--depth", "1", "--single-branch", "--", url, dir], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } });
    if (r.code !== 0) throw new UserError(`git clone failed: ${r.stderr.trim().split("\n").at(-1)}`);
    const { files, skipped } = readFolder(dir);
    // the sources now live in memory: cloned code is analyzed, never run
    return await make(basename(url).replace(/\.git$/, ""), "git", null, url, files, skipped);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
