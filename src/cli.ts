#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { parseArgs, styleText } from "node:util";
import { readCases, runBench } from "./engine/bench.ts";
import { compile, writeFiles, type Files } from "./engine/crate.ts";
import type { Component } from "./engine/inspect.ts";
import { aiRustify } from "./engine/llm.ts";
import { UserError, fromFolder, fromGit, type Project } from "./engine/project.ts";
import { promote } from "./engine/promote.ts";
import { rustify } from "./engine/rustify.ts";
import { detectToolchain } from "./engine/toolchain.ts";
import { DEMOS, VERSION, demoPath, open, startServer, summary } from "./server/server.ts";
import { loadSettings } from "./settings.ts";
import { drift, manifestText, verify } from "./engine/verify.ts";

const HELP = `RUSTEEZ ${VERSION}: find slow Python and JS/TS, port it to Rust, measure the difference.

Usage: rusteez <command> [target] [options]

  studio                     Open the web Studio (default)
  scan <target>              Explain what is slow and why
  inspect <target>           Score every component and recommend what to port
  rustify <target> -c NAME   Port components to a Rust extension with bindings and a patch
  promote <target>           Turn the whole project into a Rust crate
  bench <target>             Run the cases in rusteez.bench.json, original against Rust
  verify <target> -c NAME    Compare the port with the original on generated inputs, and hash both
  doctor                     Check the Rust, Python and Node setup

A target is a folder, a file, an https:// Git URL or a demo: ${DEMOS.join(", ")}.

Options:
  -c, --component NAME   Component to port (repeatable); default: every portable one worth porting
  -o, --out DIR          Where to write generated files (default: ./rusteez-out)
  -p, --port N           Studio port (default 4747)
      --case TEXT        Only run benchmark cases whose name contains TEXT
      --ai               Use the AI provider from Settings or .env for rustify
      --check            Compile the generated crate
      --force            Write into a folder that is not empty
      --no-open          Do not open the browser
      --manifest FILE    With verify: only check whether the source changed since FILE was made
      --json             Print JSON
  -v, --version  -h, --help`;

type Style = Parameters<typeof styleText>[0];
const paint = (s: Style, t: string) => styleText(s, t, { stream: process.stdout });
const COLOR: Record<string, Style> = { CRITICAL: "red", HIGH: "yellow", MEDIUM: "cyan", "KEEP IN ORIGINAL": "gray" };
const range = (s: [number, number] | null) => s ? `${s[0]}–${s[1]}×` : "–";
const ms = (x: number) => x >= 100 ? `${x.toFixed(0)} ms` : x >= 1 ? `${x.toFixed(1)} ms` : `${(x * 1000).toFixed(0)} µs`;

async function load(target: string | undefined): Promise<Project> {
  if (!target) throw new UserError("Name a folder, a file, a Git URL or a demo. See `rusteez --help`.");
  if (/^https:\/\//.test(target)) return fromGit(target);
  return existsSync(target) || !DEMOS.includes(target) ? fromFolder(target) : fromFolder(demoPath(target), "demo");
}

function save(dir: string, files: Files, force: boolean): string {
  const out = resolve(dir);
  if (existsSync(out) && readdirSync(out).length && !force) throw new UserError(`${out} is not empty. Choose another folder with --out, or add --force.`);
  writeFiles(out, files);
  return out;
}

function choose(components: Component[], names: string[]): Component[] {
  if (!names.length) return components.filter((c) => c.portable && c.priority !== "KEEP IN ORIGINAL");
  return names.map((n) => components.find((c) => c.id === n || c.name === n) ?? (() => { throw new UserError(`No component named ${n}. Run \`rusteez inspect\` to list them.`); })());
}

async function main(): Promise<void> {
  const { values: o, positionals: [cmd = "studio", target] } = parseArgs({ allowPositionals: true, allowNegative: true, options: {
    component: { type: "string", short: "c", multiple: true, default: [] }, out: { type: "string", short: "o", default: "rusteez-out" }, port: { type: "string", short: "p", default: "4747" },
    case: { type: "string", default: "" }, ai: { type: "boolean" }, check: { type: "boolean" }, force: { type: "boolean", default: false }, open: { type: "boolean", default: true }, json: { type: "boolean" }, manifest: { type: "string" },
    version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
  } });
  const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  if (o.version) return console.log(VERSION);
  if (o.help || cmd === "help") return console.log(HELP);

  switch (cmd) {
    case "studio": {
      const want = Number(o.port);
      if (!Number.isInteger(want) || want < 0 || want > 65535) throw new UserError("--port needs a number from 0 to 65535.");
      const { url } = await startServer(want).catch((e) => { throw e.code === "EADDRINUSE" ? new UserError(`Port ${want} is in use. Choose another one with --port.`) : e; });
      console.log(`RUSTEEZ Studio is running at ${paint("bold", url)}\nPress Ctrl+C to stop.`);
      if (o.open) {
        const [bin, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] as const : [process.platform === "darwin" ? "open" : "xdg-open", [url]] as const;
        spawn(bin, [...args], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      }
      return;
    }
    case "doctor": {
      const t = await detectToolchain();
      if (o.json) return print(t);
      const row = (ok: boolean, k: string, v: string) => console.log(`${ok ? paint("green", "ok     ") : paint("yellow", "missing")} ${k.padEnd(8)} ${v}`);
      row(true, "Node", t.node); row(!!t.python, "Python", t.python ?? "needed to scan Python code: https://python.org");
      row(!!t.cargo, "Rust", t.rustc ?? "https://rustup.rs"); row(t.canLink, "Linker", t.canLink ? t.toolchain ?? "default toolchain" : "see below");
      return console.log(`\n${t.note}`);
    }
  }
  if (!["scan", "inspect", "rustify", "promote", "bench", "verify"].includes(cmd)) throw new UserError(`Unknown command: ${cmd}. See \`rusteez --help\`.`);

  const p = await load(target), view = summary(open(p)), { components } = view.inspection;
  for (const f of view.files) if (f.error) console.error(paint("yellow", `Skipped ${f.file}: ${f.error}`));
  switch (cmd) {
    case "scan": {
      if (o.json) return print(view);
      console.log(`${paint("bold", p.name)}: ${view.files.length} files, ${view.files.reduce((a, f) => a + f.loc, 0).toLocaleString("en-US")} lines, ${view.reports.length} functions\n`);
      for (const r of view.reports.filter((r) => r.score >= 28).slice(0, 12)) {
        console.log(`${paint("bold", `${r.file}:${r.line}`)} ${r.name}  severity ${r.score}  ${r.complexity}`);
        for (const f of r.findings.slice(0, 3)) console.log(`  line ${f.line}: ${f.title}. ${paint("gray", f.why)}`);
      }
      return;
    }
    case "inspect": {
      if (o.json) return print(view.inspection);
      const w = Math.min(44, Math.max(...components.map((c) => c.id.length), 9));
      console.log(paint("gray", `${"SEV"} ${"PRIORITY".padEnd(16)} ${"COMPONENT".padEnd(w)} ${"CATEGORY".padEnd(20)} ${"SPEEDUP".padEnd(8)} EFFORT`));
      for (const c of components) console.log(`${String(c.severity).padStart(3)} ${paint(COLOR[c.priority], c.priority.padEnd(16))} ${c.id.slice(-w).padEnd(w)} ${c.category.padEnd(20)} ${range(c.speedup).padEnd(8)} ${c.effort}`);
      const top = components[0];
      if (top) console.log(`\n${top.rationale}`);
      return;
    }
    case "rustify": {
      const pick = choose(components, o.component), ids = pick.map((c) => c.id);
      if (!ids.length) throw new UserError("Nothing here is worth porting automatically. Name a component with --component.");
      const r = o.ai ? await aiRustify(loadSettings(), p.modules, ids, pick.flatMap((c) => c.blocker ?? []), (m) => console.error(m)) : await rustify(p.modules, ids);
      if (o.json) return print(r);
      for (const b of r.blocked) console.log(`${paint("yellow", "not ported")} ${b.id}: ${b.reason}${b.line ? ` (line ${b.line})` : ""}`);
      if (!r.exports.length) { process.exitCode = 1; return; }
      const patches = Object.fromEntries(r.patches.map((x) => [`${x.file.replace(/\//g, "__")}.patch`, x.diff]));
      const out = save(o.out, { ...Object.fromEntries(Object.entries(r.files).map(([k, v]) => [`${r.crate}/${k}`, v])), ...patches }, o.force);
      console.log(`${paint("green", "ported")} ${r.exports.map((e) => e.name).join(", ")}\nWritten to ${out}`);
      if (o.check) { const c = await compile(r.crate, r.files, "check"); console.log(`${c.command}: ${c.status}${c.output ? `\n${c.output}` : ""}`); if (c.status === "error") process.exitCode = 1; }
      console.log(`\nBuild it:\n  ${[`cd ${join(out, r.crate)}`, ...r.build.slice(1)].join("\n  ")}\nThen apply ${Object.keys(patches).map((x) => join(out, x)).join(", ") || "the import shown in the README"} in the project with \`git apply\`.`);
      for (const n of r.notes) console.log(`Note: ${n}`);
      return;
    }
    case "promote": {
      const r = await promote(p.modules, p.name);
      if (o.json) return print(r);
      const out = save(o.out, r.files, o.force);
      console.log(`${paint("bold", `Readiness ${r.score}/100, ${r.verdict}`)}. ${r.summary}\n`);
      for (const d of r.deps) console.log(`  ${d.module.padEnd(16)} ${d.rust.padEnd(32)} ${d.status}`);
      for (const u of r.unported) console.log(`  ${paint("yellow", "to do")} ${u.id}: ${u.reason}`);
      console.log(`\nWritten to ${out}`);
      if (o.check) { const c = await compile(r.name, r.files, "check"); console.log(`${c.command}: ${c.status}${c.output ? `\n${c.output}` : ""}`); if (c.status === "error") process.exitCode = 1; }
      return;
    }
    case "verify": {
      if (o.manifest) {
        let m: unknown;
        try { m = JSON.parse(readFileSync(o.manifest, "utf8")); } catch (e: any) { throw new UserError(`Cannot read ${o.manifest}: ${e.message}`); }
        const d = drift(p.modules, m);
        for (const x of d) console.log(`${paint(x.state === "unchanged" ? "green" : "red", x.state.padEnd(9))} ${x.file}`);
        if (d.some((x) => x.state !== "unchanged")) { console.log("The port was made from different source. Port and verify it again."); process.exitCode = 1; }
        return;
      }
      if (!p.root) throw new UserError("Cloned repositories are analyzed but never run. Clone it yourself and pass the folder.");
      const ids = choose(components, o.component).filter((c) => c.kind === "function").map((c) => c.id), all = [];
      if (!ids.length) throw new UserError("Nothing here ports automatically. Name a component with --component.");
      for (const id of ids) {
        const e = await verify(p.root, p.modules, id, VERSION);
        all.push(e);
        if (!o.json) console.log(`${paint(e.verdict === "verified" ? "green" : e.verdict === "failed" ? "red" : "yellow", e.verdict.padEnd(12))} ${id}\n  ${e.summary}`);
        if (!o.json) for (const x of e.examples.filter((x) => x.outcome === "differs").slice(0, 3)) console.log(`  ${x.args}\n    ${x.why}`);
        if (e.verdict === "failed") process.exitCode = 1;
      }
      if (o.json) return print(all);
      if (process.argv.some((a) => a === "-o" || a.startsWith("--out"))) console.log(`\nWritten to ${save(o.out, Object.fromEntries(all.map((e) => [`${e.component.replace(/[^\w.]+/g, "_")}.integrity.json`, manifestText(e.manifest)])), o.force)}`);
      return;
    }
    case "bench": {
      if (!p.root) throw new UserError("Cloned repositories are analyzed but never run. Clone it yourself and pass the folder.");
      const list = readCases(p.root).filter((c) => c.name.toLowerCase().includes(o.case.toLowerCase()));
      if (!list.length) throw new UserError("No benchmark cases. Describe them in rusteez.bench.json (see the README).");
      const results = [];
      for (const c of list) {
        const r = await runBench(p.root, p.modules, c, (m) => process.stderr.isTTY && process.stderr.write(`\r\x1b[K${c.name}: ${m}`));
        if (process.stderr.isTTY) process.stderr.write("\r\x1b[K");
        results.push(r);
        if (!o.json) console.log(`${c.name.padEnd(36)} ${ms(r.original.medianMs).padStart(9)} → ${ms(r.rust.medianMs).padStart(9)}  ${paint("bold", `${r.speedup.toFixed(1)}×`).padStart(7)}  ${r.verified ? paint("green", "same result") : paint("red", `DIFFERENT: ${r.difference}`)}`);
        if (!r.verified) process.exitCode = 1;
      }
      if (o.json) print(results);
      return;
    }
  }
}

try { process.loadEnvFile(); } catch { /* no .env here */ }
// an empty line copied from .env.example must not hide another sign-in
for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) if (process.env[k] === "") delete process.env[k];
main().catch((e) => {
  const expected = e instanceof UserError || String(e?.code).startsWith("ERR_PARSE_ARGS");
  console.error(paint("red", expected ? e.message : e?.stack ?? String(e)));
  process.exitCode = 1;
});
