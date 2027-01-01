import { useState } from "react";
import type { Scan, Source, Status } from "./api.ts";
import type { Tab } from "./App.tsx";
import { Priority, Sev, Skeleton, Tabs } from "./ui.tsx";

type Kind = "folder" | "git" | "paste" | "upload";
const SAMPLE = `def count_words(text: str) -> dict[str, int]:
    counts = {}
    for word in text.split():
        word = word.strip(".,!?").lower()
        counts[word] = counts.get(word, 0) + 1
    return counts
`;

export function Scanner({ status, scan, busy, load, inspect, go }: { status: Status | null; scan: Scan | null; busy: string; load: (s: Source, label: string, race?: boolean) => Promise<void>; inspect: (id: string) => void; go: (t: Tab) => void }) {
  const [kind, setKind] = useState<Kind>("folder"), [path, setPath] = useState(""), [url, setUrl] = useState(""), [code, setCode] = useState(SAMPLE), [lang, setLang] = useState("py"), [files, setFiles] = useState<{ file: string; source: string }[]>([]);
  const run = () => {
    if (kind === "folder") return load({ kind, path }, "Reading the folder");
    if (kind === "git") return load({ kind, url }, "Cloning the repository");
    if (kind === "paste") return load({ kind: "files", name: "pasted code", files: [{ file: `pasted.${lang}`, source: code }] }, "Parsing the code");
    return load({ kind: "files", name: "uploaded files", files }, "Parsing the files");
  };
  const read = async (list: FileList | null) => setFiles(await Promise.all([...(list ?? [])].map(async (f) => ({ file: (f.webkitRelativePath || f.name).replace(/^[/\\]+/, ""), source: await f.text() }))));
  const ready = { folder: !!path.trim(), git: !!url.trim(), paste: !!code.trim(), upload: files.length > 0 }[kind];
  return (
    <>
      <h1>Find what is slow. Port it to Rust. Prove it.</h1>
      <p className="lead">Python, JavaScript and TypeScript in. A typed Rust extension, a patch and the measurements out. Everything runs on this computer.</p>
      <div className="cols lead-cols">
        <section className="panel" aria-labelledby="own">
          <h2 id="own">Scan your code</h2>
          <Tabs label="Source" value={kind} set={setKind} options={[["folder", "Folder"], ["git", "Git URL"], ["paste", "Paste"], ["upload", "Upload"]]} />
          <form onSubmit={(e) => { e.preventDefault(); void run(); }}>
            {kind === "folder" && <label>Folder or file on this computer<input className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\code\my-project" /></label>}
            {kind === "git" && <label>Public repository<input className="mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/owner/repo" /><small>Cloned to a temporary folder, analyzed, then deleted. Its code never runs.</small></label>}
            {kind === "paste" && <><label>Language<select value={lang} onChange={(e) => setLang(e.target.value)}><option value="py">Python</option><option value="ts">TypeScript</option><option value="js">JavaScript</option></select></label><label>Code<textarea className="mono" rows={9} spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} /></label></>}
            {kind === "upload" && <label>Python, JavaScript or TypeScript files<input type="file" multiple accept=".py,.js,.mjs,.cjs,.jsx,.ts,.mts,.cts,.tsx" onChange={(e) => void read(e.target.files)} /></label>}
            <button className="primary" disabled={!ready || !!busy}>{busy || "Scan"}</button>
          </form>
        </section>
        <section className="panel" aria-labelledby="demos">
          <h2 id="demos">Or try a demo</h2>
          {!status && <Skeleton rows={6} />}
          <ul className="demos">{status?.demos.map((d) => (
            <li key={d.name}><div><b>{d.title}</b><p>{d.description}</p></div>
              <div className="acts"><button disabled={!!busy} onClick={() => void load({ kind: "demo", name: d.name }, "Scanning")}>Scan</button><button className="primary" disabled={!!busy || !status.toolchain.canLink} title={status.toolchain.canLink ? "Scan, compile the Rust port and time both versions" : status.toolchain.note} onClick={() => void load({ kind: "demo", name: d.name }, "Scanning", true)}>Race it</button></div></li>
          ))}</ul>
        </section>
      </div>
      {busy ? <section className="panel" aria-label={busy}><Skeleton rows={8} /></section> : scan && <Overview scan={scan} inspect={inspect} go={go} />}
    </>
  );
}

function Overview({ scan, inspect, go }: { scan: Scan; inspect: (id: string) => void; go: (t: Tab) => void }) {
  const cs = scan.inspection.components, worth = cs.filter((c) => c.priority !== "KEEP IN ORIGINAL"), auto = worth.filter((c) => c.portable), broken = scan.files.filter((f) => f.error);
  const loc = scan.files.reduce((a, f) => a + f.loc, 0);
  return (
    <section aria-labelledby="result">
      <div className="bar"><h2 id="result">{scan.name}</h2><button onClick={() => go("inspect")}>See every component</button></div>
      <dl className="tiles">
        <div><dt>Lines of code</dt><dd>{loc.toLocaleString("en-US")}</dd><small>in {scan.files.length} {scan.files.length === 1 ? "file" : "files"}</small></div>
        <div><dt>Worth porting</dt><dd>{worth.length}</dd><small>of {cs.length} {cs.length === 1 ? "component" : "components"}</small></div>
        <div><dt>Port automatically</dt><dd>{auto.length}</dd><small>without an AI provider</small></div>
        <div><dt>Best left alone</dt><dd>{cs.length - worth.length}</dd><small>I/O, native calls or little work</small></div>
      </dl>
      {broken.map((f) => <p key={f.file} className="note">Skipped <code>{f.file}</code>: {f.error}</p>)}
      {scan.skipped > 0 && <p className="note">Skipped {scan.skipped} files over the size or count limit.</p>}
      <h3>Why it is slow</h3>
      {worth.length === 0 && <p className="muted">No hot loops found. This code would gain little from Rust.</p>}
      <ol className="why">{worth.slice(0, 6).map((c) => {
        const r = scan.reports.filter((r) => c.members.includes(r.id)).sort((a, b) => b.score - a.score)[0];
        return (
          <li key={c.id}>
            <div className="why-head"><button className="link mono" onClick={() => inspect(c.id)}>{c.name}</button><span className="muted mono">{c.file}:{c.line}</span><span className="mono" title="Estimated growth with input size">{r?.complexity}</span><Priority p={c.priority} /><Sev v={c.severity} /></div>
            <ul>{r?.findings.slice(0, 3).map((f, i) => <li key={i}><b>Line {f.line}: {f.title}.</b> {f.why}</li>)}</ul>
          </li>
        );
      })}</ol>
      <h3>Files</h3>
      <div className="scroll"><table><thead><tr><th>File</th><th>Hot lines</th><th className="num">Lines</th></tr></thead>
        <tbody>{scan.files.map((f) => <tr key={f.file}><td className="mono">{f.file}</td><td><HeatStrip scan={scan} file={f.file} loc={f.loc} /></td><td className="num">{f.loc}</td></tr>)}</tbody></table></div>
    </section>
  );
}

/** The file from top to bottom, with each function shaded by severity. */
function HeatStrip({ scan, file, loc }: { scan: Scan; file: string; loc: number }) {
  return (
    <svg className="heat" viewBox={`0 0 ${loc} 10`} preserveAspectRatio="none" role="img" aria-label={`Hot areas of ${file}`}>
      {scan.reports.filter((r) => r.file === file).map((r) => <rect key={r.id + r.line} x={r.line - 1} width={r.endLine - r.line + 1} height="10" style={{ opacity: 0.1 + (r.score / 100) * 0.9 }}><title>{`${r.name}: severity ${r.score}`}</title></rect>)}
    </svg>
  );
}
