import { useEffect, useState } from "react";
import { call, stream, type AiResult, type CompileStatus, type Promotion, type Scan, type Status } from "./api.ts";
import type { Tab } from "./App.tsx";
import { Copy, Fail, FileTree, PatchView, SideBySide, Tabs, pairUp } from "./ui.tsx";

interface Props { scan: Scan; selected: string | null; select: (id: string) => void; status: Status | null; go: (t: Tab) => void }
const functions = (scan: Scan, file: string) => scan.reports.filter((r) => r.file === file).map((r) => ({ name: r.cls ? `${r.cls}.${r.name}` : r.name, line: r.line, endLine: r.endLine, heat: r.findings.map((f) => f.line) }));

export function Studio(p: Props) {
  const [mode, setMode] = useState<"one" | "all">("one");
  return (
    <>
      <div className="bar"><h1>Rustify &amp; Diff</h1><Tabs label="Scope" value={mode} set={setMode} options={[["one", "One component"], ["all", "Whole project"]]} /></div>
      {mode === "one" ? <One {...p} /> : <Whole {...p} />}
    </>
  );
}

function Compile({ body, ready, note }: { body: unknown; ready: boolean; note?: string }) {
  const [state, set] = useState<CompileStatus | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [show, setShow] = useState(true);
  const run = async () => { setBusy(true); setError(""); set(null); try { set(await stream<CompileStatus>("/api/check", body, () => {})); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  return (
    <>
      <button onClick={() => void run()} disabled={busy || !ready} title={ready ? "Runs cargo check on the generated crate" : note}>{busy ? "Compiling…" : "Check that it compiles"}</button>
      {state?.status === "ok" && <span className="ok" role="status">Compiles ({(state.ms / 1000).toFixed(1)} s)</span>}
      {state?.status === "unavailable" && <span className="warn" role="status">{state.output}</span>}
      {state?.status === "error" && show && <div className="wide"><p className="fail" role="alert">cargo check failed</p><pre className="out">{state.output}</pre><button className="small" onClick={() => setShow(false)}>Hide output</button></div>}
      <Fail>{error}</Fail>
    </>
  );
}

function One({ scan, selected, select, status, go }: Props) {
  const fns = scan.inspection.components.filter((c) => c.kind === "function"), c = fns.find((x) => x.id === selected) ?? fns[0];
  const [r, set] = useState<AiResult | null>(null), [error, setError] = useState(""), [view, setView] = useState<"side" | "patch" | "files">("side"), [log, setLog] = useState(""), [source, setSource] = useState("");
  const ai = status && status.settings.provider !== "builtin";
  useEffect(() => {
    if (!c) return;
    let live = true;
    set(null); setError("");
    Promise.all([call<AiResult>("/api/rustify", { project: scan.id, ids: [c.id] }), call<{ source: string }>(`/api/source?project=${scan.id}&file=${encodeURIComponent(c.file)}`)])
      .then(([x, s]) => { if (live) { set(x); setSource(s.source); } }, (e) => live && setError(e.message));
    return () => { live = false; };
  }, [scan.id, c]);
  if (!c) return <p className="muted">This project has no standalone functions.</p>;
  const askAi = async () => { setError(""); setLog("Starting"); try { set(await stream<AiResult>("/api/ai", { project: scan.id, ids: [c.id] }, setLog)); } catch (e: any) { setError(e.message); } finally { setLog(""); } };
  const done = r && r.exports.length > 0, builtin = r?.engine === "built-in";
  const pairs = !r || !done ? [] : builtin ? r.rustFile ? pairUp(source, r.rust, c.file, functions(scan, c.file)).filter((p) => p.title === "module" ? p.right.includes("use ") || p.right.includes("static ") || p.right.includes("const ") : true).map((p) => p.title === "module" ? { ...p, left: "" } : p) : [] : [{ title: c.name, left: r.original, right: r.rust, leftLang: c.file.endsWith(".py") ? "python" : "typescript", first: c.line }];
  return (
    <>
      <div className="bar">
        <label className="inline grow">Component<select value={c.id} onChange={(e) => select(e.target.value)}>{fns.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.file}, severity {f.severity})</option>)}</select></label>
        {done && <Tabs label="View" value={view} set={setView} options={[["side", "Side by side"], ["patch", "Drop-in patch"], ["files", "Crate files"]]} />}
      </div>
      <Fail>{error}</Fail>
      {!r && !error && <p className="muted" role="status">Porting…</p>}
      {r?.blocked.map((b) => (
        <div key={b.id} className="panel"><h2>The built-in engine cannot port this one</h2><p>{b.line ? `Line ${b.line}: ` : ""}{b.reason}.</p><p className="muted">It refuses code it cannot translate exactly, instead of guessing. Refactor that part, or let an AI provider try.</p></div>
      ))}
      {r && !done && (ai
        ? <button className="primary" disabled={!!log} onClick={() => void askAi()}>{log ? `${log}…` : "Port it with AI"}</button>
        : <button onClick={() => go("settings")}>Set up an AI provider</button>)}
      {done && (
        <>
          <div className="bar actions">
            {builtin ? <><Compile key={c.id} body={{ project: scan.id, ids: [c.id] }} ready={!!status?.toolchain.cargo} note={status?.toolchain.note} />
              <a className="button" href={`/api/download?project=${scan.id}&id=${encodeURIComponent(c.id)}`} download>Download crate and patch</a>
              {scan.canBench && <button onClick={() => go("arena")}>Benchmark it</button>}</>
              : <span className={r.check?.status === "ok" ? "ok" : "warn"}>{r.check?.status === "ok" ? "Compiles" : r.check?.status === "unavailable" ? "Not compiled: no Rust toolchain" : "Does not compile yet"}</span>}
            <span className="muted">Engine: {r.engine}</span>
          </div>
          {r.check?.status === "error" && <pre className="out">{r.check.output}</pre>}
          {view === "side" && <SideBySide pairs={pairs} leftName={c.file} rightName={r.rustFile ?? "src/lib.rs"} />}
          {view === "patch" && (r.patches.length ? r.patches.map((p) => <section key={p.file}><div className="bar"><h2 className="mono">{p.file}</h2><Copy text={p.diff} /></div><p className="muted">Only adds lines. Without the compiled crate, the original function keeps working.</p><PatchView diff={p.diff} /></section>) : <p className="muted">This function cannot be swapped with a patch. See the notes below.</p>)}
          {view === "files" && <FileTree files={r.files} />}
          <h3>Build it</h3>
          <div className="steps"><pre className="out">{r.build.join("\n")}</pre><Copy text={r.build.join("\n")} /></div>
          {r.notes.length > 0 && <ul className="notes">{r.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        </>
      )}
    </>
  );
}

const TONE: Record<Promotion["deps"][number]["status"], string> = { "built in": "ok", crate: "ok", partial: "warn", "no equivalent": "bad" };
function Whole({ scan, status }: Props) {
  const [p, set] = useState<Promotion | null>(null), [error, setError] = useState(""), [view, setView] = useState<"side" | "files">("side"), [file, setFile] = useState("");
  useEffect(() => { let live = true; call<Promotion>("/api/promote", { project: scan.id }).then((v) => live && set(v), (e) => live && setError(e.message)); return () => { live = false; }; }, [scan.id]);
  if (error) return <Fail>{error}</Fail>;
  if (!p) return <p className="muted" role="status">Porting the whole project…</p>;
  const pair = p.pairs.find((x) => x.original === file) ?? p.pairs.find((x) => x.original === p.entry) ?? p.pairs[0], total = p.ported.length + p.unported.length;
  return (
    <>
      <section className="panel ready">
        <div className="score"><b>{p.score}</b><span>of 100</span></div>
        <div><h2>{p.verdict}</h2><p>{p.summary}</p><div className="meter" role="img" aria-label={`${p.ported.length} of ${total} functions ported`}><i style={{ width: `${total ? (100 * p.ported.length) / total : 0}%` }} /></div></div>
      </section>
      <div className="bar actions">
        <Compile body={{ project: scan.id, promote: true }} ready={!!status?.toolchain.cargo} note={status?.toolchain.note} />
        <a className="button primary" href={`/api/download?project=${scan.id}`} download>Download Rust project</a>
      </div>
      <div className="cols">
        <section><h3>Dependencies</h3>{p.deps.length ? <div className="scroll"><table><thead><tr><th>Import</th><th>Rust</th><th>Status</th></tr></thead><tbody>{p.deps.map((d) => <tr key={d.module}><td className="mono">{d.module}</td><td>{d.rust}{d.note && <small>{d.note}</small>}</td><td className={TONE[d.status]}>{d.status}</td></tr>)}</tbody></table></div> : <p className="muted">No third-party or library imports.</p>}</section>
        <section><h3>Left to do by hand</h3>{p.unported.length ? <ul className="findings">{p.unported.map((u, i) => <li key={i}><b className="mono">{u.name}</b> <span className="muted mono">{u.file}{u.line ? `:${u.line}` : ""}</span><br />{u.reason}</li>)}</ul> : <p>Nothing. Every function was ported.</p>}</section>
      </div>
      <div className="bar"><Tabs label="View" value={view} set={setView} options={[["side", "Side by side"], ["files", "Project files"]]} />
        {view === "side" && pair && <label className="inline">Module<select value={pair.original} onChange={(e) => setFile(e.target.value)}>{p.pairs.map((x) => <option key={x.original}>{x.original}</option>)}</select></label>}</div>
      {view === "files" ? <FileTree files={p.files} /> : pair ? <SideBySide key={pair.original} pairs={pairUp(pair.source, pair.code, pair.original, functions(scan, pair.original))} leftName={pair.original} rightName={pair.rust} /> : <p className="muted">No module was ported.</p>}
    </>
  );
}
