// Finds Python and a Rust toolchain that can really link, and runs commands.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RunResult { code: number; stdout: string; stderr: string; ms: number }

export function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; onOutput?: (chunk: string) => void } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, windowsHide: true });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { stderr += `\ntimed out after ${opts.timeoutMs} ms`; p.kill("SIGKILL"); }, opts.timeoutMs ?? 600_000);
    p.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; opts.onOutput?.(d); });
    p.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    p.stdin.on("error", () => {});
    p.stdin.end(opts.input ?? "");
    const done = (code: number) => { clearTimeout(timer); resolve({ code, stdout, stderr, ms: performance.now() - t0 }); };
    p.on("error", (e) => { stderr += e.message; done(-1); });
    p.on("close", (code) => done(code ?? -1));
  });
}

/** Build cache. Short on purpose: Windows linkers stop at 260-character paths. */
export function cacheDir(): string {
  const dir = process.env.RUSTEEZ_CACHE || join(tmpdir(), "rusteez");
  mkdirSync(dir, { recursive: true });
  return dir;
}

let python: Promise<string | null> | undefined;
export function findPython(): Promise<string | null> {
  return python ??= (async () => {
    for (const c of [process.env.RUSTEEZ_PYTHON, "python3", "python", "py"]) {
      if (c && (await run(c, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"])).code === 0) return c;
    }
    return null;
  })();
}

export interface Toolchain {
  cargo: string | null; rustc: string | null; canLink: boolean; toolchain: string | null; gnuWindows: boolean; /** a C compiler for the optional allocator */ cc: boolean;
  python: string | null; node: string; note: string;
}

let cached: Promise<Toolchain> | undefined;
export function detectToolchain(fresh = false): Promise<Toolchain> {
  if (fresh) python = cached = undefined;
  return cached ??= detect();
}

async function detect(): Promise<Toolchain> {
  const py = await findPython();
  const base = { python: py && (await run(py, ["--version"])).stdout.trim(), node: process.version, toolchain: null, gnuWindows: false, canLink: false, cc: false };
  const [cargo, rustc] = await Promise.all([run("cargo", ["--version"]), run("rustc", ["--version"])]);
  if (cargo.code !== 0 || rustc.code !== 0) {
    return { ...base, cargo: null, rustc: null, note: "No Rust toolchain found. Scans and code generation still work; install Rust from https://rustup.rs to compile and benchmark." };
  }
  const found = { ...base, cargo: cargo.stdout.trim(), rustc: rustc.stdout.trim() };
  // `rustc --version` succeeding says nothing about the linker, so link something.
  const list = (await run("rustup", ["toolchain", "list"])).stdout;
  const gnu = list.split(/\s+/).find((x) => x.includes("windows-gnu")) ?? null;
  const dir = mkdtempSync(join(cacheDir(), "probe-"));
  try {
    writeFileSync(join(dir, "p.rs"), "fn main() {}\n");
    for (const tc of [null, gnu]) {
      if (tc === null && gnu === null && list === "" && !found.rustc) continue;
      const r = await run("rustc", [...(tc ? [`+${tc}`] : []), "p.rs", "-o", join(dir, "p.exe")], { cwd: dir });
      if (r.code === 0) {
        const host = (await run("rustc", [...(tc ? [`+${tc}`] : []), "-vV"])).stdout;
        const gnuWindows = host.includes("windows-gnu");
        return { ...found, canLink: true, toolchain: tc, gnuWindows, cc: !gnuWindows || (await run("gcc", ["--version"])).code === 0, note: tc ? `The default toolchain cannot link, so RUSTEEZ uses ${tc}.` : "Ready." };
      }
      if (!gnu) break;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return { ...found, note: process.platform === "win32"
    ? "rustc works but cannot link. Install the Visual Studio C++ Build Tools, or MinGW plus `rustup toolchain install stable-x86_64-pc-windows-gnu`."
    : "rustc works but cannot link. Install a C linker (for example `apt install build-essential` or `xcode-select --install`)." };
}

/** Run cargo with the toolchain that links, sharing one target dir so dependencies compile once. */
export async function cargo(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const tc = await detectToolchain();
  const env: Record<string, string> = { CARGO_TARGET_DIR: join(cacheDir(), "target"), CARGO_TERM_COLOR: "never", ...extraEnv };
  const py = await findPython();
  if (py) env.PYO3_PYTHON = py;
  if (tc.gnuWindows && !process.env.LIBNODE_PATH) {
    // napi's build script insists on a libnode.dll here although symbols resolve at load time; an empty archive satisfies it.
    const stub = join(cacheDir(), "libnode-stub");
    if (!existsSync(join(stub, "libnode.dll"))) {
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, "libnode.dll.a"), "!<arch>\n");
      writeFileSync(join(stub, "libnode.dll"), "");
    }
    env.LIBNODE_PATH = stub;
  }
  return run("cargo", [...(tc.toolchain ? [`+${tc.toolchain}`] : []), ...args], { cwd, env, timeoutMs: 900_000 });
}
