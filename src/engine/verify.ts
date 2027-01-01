// Evidence that a port still does what the original did: same results on generated inputs, and hashes that reveal later changes.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { HARNESS_ENV, buildKernel, harness, readCases } from "./bench.ts";
import { crateDir } from "./crate.ts";
import type { Module } from "./ir.ts";
import { UserError } from "./project.ts";
import type { PortedFn } from "./transpile.ts";
import { detectToolchain, findPython, run } from "./toolchain.ts";

/**
 * same: equal results. error: both raised. stopped: the port raised where the original returned, so nothing wrong came out.
 * differs: the port returned something else. hang: a call ran for more than 2 seconds and was not compared.
 */
export type Outcome = "same" | "error" | "stopped" | "differs" | "hang";
export const STEPS = [
  ["source", "Fingerprint the source"], ["translate", "Translate without guessing"], ["compile", "Compile with safety rules on"],
  ["compare", "Run both versions on the same inputs"], ["seal", "Record the hashes"],
] as const;
export type Step = (typeof STEPS)[number][0];
export interface Progress { step: Step; detail: string }
export interface Manifest {
  tool: string; version: string; component: string; createdAt: string; runtime: string; rustc: string;
  /** sha-256 of each file */
  source: Record<string, string>; generated: Record<string, string>; binary: { name: string; bytes: number; sha256: string };
  dependencies: { name: string; version: string; checksum: string | null }[];
  comparison: { seed: number; inputs: number } & Record<Outcome, number>;
  verdict: Evidence["verdict"];
}
export interface Evidence {
  component: string; signature: string; verdict: "verified" | "failed" | "inconclusive"; summary: string;
  outcomes: Outcome[]; counts: Record<Outcome, number>; examples: { outcome: Outcome; args: string | null; why: string }[];
  forbidsUnsafe: string[]; manifest: Manifest; manifestHash: string; ms: number;
}

const sha = (x: string | Buffer): string => createHash("sha256").update(x).digest("hex");
const hashes = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sha(v)]));
const sourceHashes = (mods: Module[], files: string[]) => hashes(Object.fromEntries(mods.filter((m) => files.includes(m.file)).map((m) => [m.file, m.source])));

/** Registry checksums that cargo wrote for this build. */
function locked(crate: string): Manifest["dependencies"] {
  const p = join(crateDir(crate), "Cargo.lock");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("[[package]]").slice(1).flatMap((b) => {
    const get = (k: string) => new RegExp(`^${k} = "([^"]+)"`, "m").exec(b)?.[1];
    return get("source") ? [{ name: get("name")!, version: get("version")!, checksum: get("checksum") ?? null }] : [];
  });
}

export const fuzzTypes = (f: PortedFn, m: Module): unknown[] => { const ps = m.funcs.find((x) => x.name === f.name)!.params; return f.params.map((p, i) => ps[i]?.buf ? { ...p.type, buf: true } : p.type); };

/** Feed both versions the same generated inputs in their own runtime. A call that hangs is skipped and the run goes on after it. */
export async function compare(py: boolean, root: string, spec: { file: string; function: string; setup?: string; fixtures?: string; artifact: string; crate: string; seed: number; types: unknown[]; records: unknown[] }, runs: number, budget: number, progress: (n: number) => void = () => {}): Promise<Pick<Evidence, "outcomes" | "examples">> {
  const outcomes: Outcome[] = [], examples: Evidence["examples"] = [];
  let until = performance.now() + budget * 1000;
  for (let from = 0, hangs = 0; from < runs && hangs < 4 && performance.now() < until;) {
    let seen = outcomes.length;
    progress(seen);
    const r = await run(py ? (await findPython())! : process.execPath, [harness(py), JSON.stringify({ ...spec, root, variant: "fuzz", runs, from, budget: (until - performance.now()) / 1000 })], { cwd: root, timeoutMs: 60_000, env: HARNESS_ENV, onOutput: (c) => { const n = seen + c.split('"out"').length - 1; if (n >> 4 !== seen >> 4) progress(n); seen = n; } });
    let open = false;
    for (const l of r.stdout.split("\n")) {
      let v: any;
      try { v = JSON.parse(l); } catch { continue; } // the module itself may print while it loads
      if (typeof v?.i !== "number") continue;
      from = v.i + 1;
      open = !!v.start;
      if (v.start) continue;
      outcomes.push(v.out);
      if (v.why && (examples.length < 12 || v.out === "differs") && !examples.some((e) => e.outcome === v.out && e.why === v.why)) examples.push({ outcome: v.out, args: v.args ?? null, why: v.why });
    }
    if (r.code === 0) break;
    if (!open) throw new Error(`The comparison could not run: ${/^\w*Error\b.*$/m.exec(r.stderr)?.[0] ?? r.stderr.trim().split("\n").slice(-3).join(" ")}`);
    hangs++;
    until += 2500; // a hang must not use up the time for the other inputs
    outcomes.push("hang");
  }
  return { outcomes, examples };
}

export async function verify(root: string, mods: Module[], id: string, version: string, log: (p: Progress) => void = () => {}, runs = 400, budget = 6): Promise<Evidence> {
  const t0 = performance.now(), [file, fn] = id.split("::"), m = mods.find((x) => x.file === file), tc = await detectToolchain();
  if (!m) throw new UserError(`${file} is not part of this project.`);
  if (!tc.canLink) throw new UserError(`Verification runs the compiled port, and this machine cannot build it yet. ${tc.note}`);
  const py = m.lang === "python", hash = sourceHashes(mods, [file])[file];
  log({ step: "source", detail: `${file} sha256 ${hash.slice(0, 16)}` });
  log({ step: "translate", detail: fn });
  const k = await buildKernel(root, mods, m, fn, (s) => { if (s.startsWith("Compiling")) log({ step: "compile", detail: "cargo build --release" }); });

  // ---- same inputs, both versions
  const seed = parseInt(hash.slice(0, 7), 16), setup = readCases(root).find((c) => c.file === file && c.function === fn);
  const { outcomes, examples } = await compare(py, root, { file, function: fn, setup: setup?.setup, fixtures: setup?.fixtures, artifact: k.artifact, crate: k.crate, seed, types: fuzzTypes(k.fn, m), records: k.records }, runs, budget, (n) => log({ step: "compare", detail: `${n} of up to ${runs} inputs` }));
  const counts = { same: 0, error: 0, stopped: 0, differs: 0, hang: 0 };
  for (const o of outcomes) counts[o]++;
  // an input set that nearly always raises says little about the results
  const verdict = counts.differs ? "failed" : counts.same >= 20 ? "verified" : "inconclusive";

  // ---- hashes
  log({ step: "seal", detail: `${Object.keys(k.files).length} files and the library` });
  const binary = readFileSync(k.binary);
  const manifest: Manifest = {
    tool: "RUSTEEZ", version, component: id, createdAt: new Date().toISOString(), runtime: py ? tc.python ?? "Python" : `Node ${process.version}`, rustc: tc.rustc ?? "",
    source: { [file]: hash }, generated: hashes(k.files), binary: { name: basename(k.binary), bytes: binary.length, sha256: sha(binary) },
    dependencies: locked(k.crate), comparison: { seed, inputs: outcomes.length, ...counts }, verdict,
  };
  const n = outcomes.length, said = counts.same + counts.error;
  return {
    component: id, signature: `${fn}(${k.fn.params.map((p) => p.name).join(", ")})`, verdict, outcomes, counts, examples: examples.sort((a, b) => +(b.outcome === "differs") - +(a.outcome === "differs")),
    summary: verdict === "failed" ? `${counts.differs} of ${n} inputs gave a different result. Do not ship this port.`
      : verdict === "inconclusive" ? `Only ${counts.same} of ${n} generated inputs returned a result, which is too few to judge. Add a case for this function to rusteez.bench.json.`
        : `${said} of ${n} inputs behaved the same in both versions${counts.stopped ? `. On ${counts.stopped} the port stopped with an error instead of returning a wrong value` : ""}. No input gave a different result.`,
    forbidsUnsafe: Object.entries(k.files).filter(([, v]) => v.includes("#![forbid(unsafe_code)]")).map(([f]) => f), manifest, manifestHash: sha(manifestText(manifest)), ms: performance.now() - t0,
  };
}

/** The exact bytes of a saved manifest, which `manifestHash` covers. */
export const manifestText = (m: Manifest): string => `${JSON.stringify(m, null, 2)}\n`;

/** What changed in the source since a manifest was made. */
export function drift(mods: Module[], manifest: unknown): { file: string; state: "unchanged" | "changed" | "missing" }[] {
  const source = (manifest as Manifest)?.source;
  if (!source || typeof source !== "object" || !Object.values(source).every((v) => typeof v === "string")) throw new UserError("That is not a RUSTEEZ integrity manifest.");
  const now = sourceHashes(mods, Object.keys(source));
  return Object.entries(source).map(([file, h]) => ({ file, state: !now[file] ? "missing" : now[file] === h ? "unchanged" : "changed" }));
}
