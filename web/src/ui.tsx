import { Fragment, useState, type ReactNode } from "react";
import hljs from "highlight.js/lib/core";
import ini from "highlight.js/lib/languages/ini";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import typescript from "highlight.js/lib/languages/typescript";
import type { Component } from "./api.ts";

for (const [n, l] of Object.entries({ ini, json, markdown, python, rust, typescript })) hljs.registerLanguage(n, l);
const LANG: Record<string, string> = { py: "python", rs: "rust", toml: "ini", md: "markdown", json: "json" };
export const langOf = (file: string): string => LANG[file.split(".").at(-1)!] ?? "typescript";

/** Highlighted HTML per line. Spans that cross a line break are closed and reopened. highlight.js escapes the source. */
function lines(code: string, lang: string): string[] {
  const open: string[] = [];
  return hljs.highlight(code.replace(/\n$/, ""), { language: lang }).value.split("\n").map((l) => {
    const start = open.join("");
    for (const t of l.match(/<span[^>]*>|<\/span>/g) ?? []) t === "</span>" ? open.pop() : open.push(t);
    return start + l + "</span>".repeat(open.length);
  });
}

export function Code({ code, lang, first = 1, heat }: { code: string; lang: string; first?: number; heat?: Set<number> }) {
  return (
    <pre className="code" tabIndex={0}>
      {lines(code, lang).map((html, i) => (
        <div key={i} className={heat?.has(first + i) ? "ln hot" : "ln"}>
          <span className="no">{first + i}</span>
          <code dangerouslySetInnerHTML={{ __html: html || " " }} />
        </div>
      ))}
    </pre>
  );
}

/** Before and after columns for a unified diff. */
export function PatchView({ diff }: { diff: string }) {
  const rows = diff.split("\n").slice(2), lang = langOf(/^--- a\/(.*)$/m.exec(diff)?.[1] ?? "");
  let a = 0, b = 0;
  return (
    <div className="patch" role="table" aria-label="Before and after" tabIndex={0}>
      {rows.filter(Boolean).map((r, i) => {
        const h = /^@@ -(\d+),\d+ \+(\d+)/.exec(r);
        if (h) { a = +h[1]; b = +h[2]; return <div key={i} className="hunk" role="row">{r}</div>; }
        const add = r[0] === "+", html = lines(r.slice(1) || " ", lang)[0];
        return (
          <div key={i} className={add ? "row add" : "row"} role="row">
            <span className="no">{add ? "" : a++}</span><code role="cell" dangerouslySetInnerHTML={{ __html: add ? "" : html }} />
            <span className="no">{b++}</span><code role="cell" dangerouslySetInnerHTML={{ __html: html }} />
          </div>
        );
      })}
    </div>
  );
}

export interface Pair { title: string; left: string; right: string; leftLang: string; first: number; heat?: Set<number> }
/** Original and Rust next to each other, aligned function by function. */
export function SideBySide({ pairs, leftName, rightName }: { pairs: Pair[]; leftName: string; rightName: string }) {
  return (
    <div className="sbs">
      <div className="sbs-head">{leftName}</div><div className="sbs-head rust">{rightName}</div>
      {pairs.map((p, i) => (
        <Fragment key={i}>
          <div className="sbs-cell">{p.left ? <Code code={p.left} lang={p.leftLang} first={p.first} heat={p.heat} /> : <p className="muted pad">No counterpart in the original.</p>}</div>
          <div className="sbs-cell">{p.right ? <Code code={p.right} lang="rust" /> : <p className="muted pad">Not ported.</p>}</div>
        </Fragment>
      ))}
    </div>
  );
}

/** Cut a generated module at its `/// Port of` markers and pair each piece with its source lines. */
export function pairUp(source: string, rust: string, file: string, fns: { name: string; line: number; endLine: number; heat?: number[] }[]): Pair[] {
  const src = source.split(/\r?\n/), parts = rust.split(/^(?=\/\/\/ (?:Port of |TODO\(rusteez\): )`)/m), leftLang = langOf(file), seen = new Set<string>();
  const pairs: Pair[] = [{ title: "module", left: "", right: parts[0].trim(), leftLang, first: 1 }];
  const firstFn = Math.min(...fns.map((f) => f.line), src.length + 1);
  if (firstFn > 1) { pairs[0].left = src.slice(0, firstFn - 1).join("\n").trimEnd(); if (!pairs[0].left.trim()) pairs[0].left = ""; }
  for (const p of parts.slice(1)) {
    const name = /`([^`]+)`/.exec(p)![1], f = fns.find((x) => x.name === name && !seen.has(name));
    seen.add(name);
    pairs.push({ title: name, left: f ? src.slice(f.line - 1, f.endLine).join("\n") : "", right: p.trimEnd(), leftLang, first: f?.line ?? 1, heat: new Set(f?.heat) });
  }
  return pairs.filter((p) => p.left || p.right);
}

export const Priority = ({ p }: { p: Component["priority"] }) => <span className={`prio ${p.split(" ")[0].toLowerCase()}`}>{p}</span>;
export const range = (s: [number, number] | null) => s ? `${s[0]}–${s[1]}×` : "–";
export const Sev = ({ v }: { v: number }) => <span className="sev" title={`Severity ${v} of 100`}><i style={{ width: v * 0.66 }} /><b>{v}</b></span>;

export function Tabs<T extends string>({ value, set, options, label }: { value: T; set: (v: T) => void; options: [T, string][]; label: string }) {
  return <div className="seg" role="group" aria-label={label}>{options.map(([v, t]) => <button key={v} aria-pressed={v === value} onClick={() => set(v)}>{t}</button>)}</div>;
}
export function Fail({ children }: { children: ReactNode }) { return children ? <p className="fail" role="alert">{children}</p> : null; }
export const Skeleton = ({ rows = 3 }: { rows?: number }) => <div className="skeleton" aria-hidden="true">{Array.from({ length: rows }, (_, i) => <i key={i} style={{ width: `${92 - (i * 17) % 40}%` }} />)}</div>;
export function Copy({ text }: { text: string }) {
  const [done, set] = useState(false);
  return <button className="small" onClick={() => void navigator.clipboard.writeText(text).then(() => { set(true); setTimeout(() => set(false), 1500); })}>{done ? "Copied" : "Copy"}</button>;
}
export function FileTree({ files }: { files: Record<string, string> }) {
  const names = Object.keys(files).sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const [sel, set] = useState(names.find((n) => n.startsWith("src/") && !/\/(rt|records|lib)\.rs$/.test(n)) ?? names[0]), file = files[sel] !== undefined ? sel : names[0];
  return (
    <div className="files">
      <ul>{names.map((n) => <li key={n}><button aria-pressed={n === file} onClick={() => set(n)}>{n}</button></li>)}</ul>
      <div><div className="bar"><span className="mono">{file}</span><Copy text={files[file]} /></div><Code code={files[file]} lang={langOf(file)} /></div>
    </div>
  );
}
