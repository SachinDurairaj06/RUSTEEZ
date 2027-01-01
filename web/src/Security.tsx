import { useState } from "react";
import { call, stream, type Drift, type Evidence, type Progress, type Scan, type Status } from "./api.ts";
import { Copy, Fail } from "./ui.tsx";

type Step = Progress["step"];
/** What each link of the chain protects against. */
const CHAIN: { id: Step; title: string; why: string }[] = [
  { id: "source", title: "Fingerprint the source", why: "A SHA-256 hash pins the exact code this port was made from. Change one character and the hash no longer matches." },
  { id: "translate", title: "Translate without guessing", why: "Every expression is translated from inferred types. If RUSTEEZ cannot keep a meaning exactly, it refuses the function and names the line." },
  { id: "compile", title: "Compile with safety rules on", why: "The ported code carries forbid(unsafe_code), so the compiler rejects any unsafe block. Integer overflow stops the call instead of wrapping." },
  { id: "compare", title: "Run both versions", why: "The original and the port get the same generated inputs, in the real Python or Node. Values and shapes have to match, and every input that only one of them rejects is listed." },
  { id: "seal", title: "Record the hashes", why: "Every generated file, the library and each dependency go into one manifest, so a later change can be seen." },
];
const OUTCOME = {
  same: ["Same result", "Both versions returned equal values."], error: ["Both raised", "Both versions rejected the input."],
  stopped: ["Port stopped", "The port raised an error where the original returned. Nothing wrong came out."], hang: ["Skipped", "The call ran for more than 2 seconds, so it was not compared."],
  differs: ["Different result", "The port returned something the original did not. This fails verification."],
} as const;
const VERDICT = { verified: "Verified", failed: "Failed", inconclusive: "Inconclusive" };

export function Security({ scan, status, selected, select }: { scan: Scan; status: Status | null; selected: string | null; select: (id: string) => void }) {
  const fns = scan.inspection.components.filter((c) => c.portable), c = fns.find((f) => f.id === selected) ?? fns[0];
  const [all, setAll] = useState<Record<string, Evidence>>({}), [running, setRunning] = useState<string | null>(null), [seen, setSeen] = useState<Partial<Record<Step, string>>>({}), [errors, setErrors] = useState<Record<string, string>>({});
  const able = !!status?.toolchain.canLink && scan.canBench, e = c && all[c.id], live = running === c?.id, at = CHAIN.findLastIndex((s) => s.id in seen);
  const run = async (id: string) => {
    setRunning(id); setSeen({}); setErrors(({ [id]: _, ...rest }) => rest); setAll(({ [id]: _, ...rest }) => rest);
    try { const r = await stream<Evidence, Progress>("/api/verify", { project: scan.id, id }, (p) => setSeen((s) => ({ ...s, [p.step]: p.detail }))); setAll((a) => ({ ...a, [id]: r })); }
    catch (x: any) { setErrors((a) => ({ ...a, [id]: x.message })); }
    finally { setRunning(null); }
  };
  const proof = (s: Step): string | null => {
    if (!e) return live ? seen[s] ?? null : null;
    const m = e.manifest;
    return { source: `sha256 ${Object.values(m.source)[0]}`, translate: e.signature, compile: `${m.rustc.split(" (")[0]}, unsafe forbidden in ${e.forbidsUnsafe.length} ported files`, compare: `${m.comparison.inputs} inputs, seed ${m.comparison.seed}, ${m.runtime}`, seal: `manifest ${e.manifestHash}` }[s];
  };
  return (
    <div className="secure">
      <header className="sec-head">
        <div><h1>Switch to Rust without changing what the code does</h1><p className="lead">Pick a function. RUSTEEZ ports it, attacks the port with generated inputs and records what it found.</p></div>
        {c && <div className="sec-pick"><label>Function<select value={c.id} disabled={!!running} onChange={(x) => select(x.target.value)}>{fns.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.file})</option>)}</select></label>
          <button className="primary" disabled={!able || !!running} onClick={() => void run(c.id)}>{live ? "Verifying" : e ? "Verify again" : "Verify integrity"}</button></div>}
      </header>
      {!c && <p className="note">No function here ports automatically, so there is nothing to verify.</p>}
      {!scan.canBench && <p className="note">Verification runs the code, and cloned repositories are never run. Clone it yourself and scan the folder.</p>}
      {scan.canBench && status && !status.toolchain.canLink && <p className="note">{status.toolchain.note}</p>}
      <Fail>{c && errors[c.id]}</Fail>

      <div className="sec-grid">
        <ol className="chain" aria-label="Chain of evidence">{CHAIN.map((s, i) => {
          const failed = s.id === "compare" && e?.verdict === "failed", state = e ? failed ? "bad" : "done" : live ? i < at ? "done" : i === at ? "now" : "" : "";
          return <li key={s.id} className={state}><span className="node-no">{String(i + 1).padStart(2, "0")}</span><div><h3>{s.title}</h3><p>{s.why}</p>{proof(s.id) && <code className="proof">{proof(s.id)}</code>}</div></li>;
        })}</ol>
        <div className="sec-result" aria-live="polite">{e ? <Result e={e} /> : live ? <div className="sec-wait"><p className="busy">{CHAIN[Math.max(0, at)].title}</p><p className="muted">{at >= 0 ? seen[CHAIN[at].id] : ""}</p></div>
          : <div className="sec-wait"><p>No evidence yet for <b>{c?.name ?? "this project"}</b>.</p><p className="muted">A run takes from a few seconds to a minute, most of it compiling.</p></div>}</div>
      </div>

      <section className="sec-limits" aria-labelledby="limits">
        <h2 id="limits">What keeps integrity, and where it ends</h2>
        <dl>
          <div><dt>Enforced by the compiler</dt><dd>No unsafe memory access in ported code, no data races, no silent integer wraparound. The Python and Node binding layers and the third-party crates do contain unsafe code, which their own projects maintain.</dd></div>
          <div><dt>Tested, not proven</dt><dd>Equal results on the generated inputs and on your benchmark cases. Testing finds differences; it cannot show that none exist. Add cases that look like your real data.</dd></div>
          <div><dt>Different on purpose</dt><dd>Python integers have no limit, and the port uses 64 bits. Past that it raises OverflowError instead of returning a wrong number. Some malformed inputs that JavaScript accepts stop with an error.</dd></div>
          <div><dt>Your way back</dt><dd>The generated patch keeps the original function and uses it when the compiled module is missing. Remove the module and the project runs as before.</dd></div>
          <div><dt>Not covered</dt><dd>A hash shows that something changed, not who changed it. Sign your releases for that. Dependency checksums come from the crate registry and are not a vulnerability scan: run cargo audit.</dd></div>
        </dl>
      </section>
      <DriftCheck scan={scan} />
    </div>
  );
}

function Result({ e }: { e: Evidence }) {
  const m = e.manifest, save = () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([`${JSON.stringify(m, null, 2)}\n`], { type: "application/json" })); a.download = `${e.component.replace(/[^\w.]+/g, "_")}.integrity.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
  const files = [...Object.entries(m.source), ...Object.entries(m.generated), [m.binary.name, m.binary.sha256] as [string, string]];
  return (
    <>
      <div className={`verdict ${e.verdict}`}><b>{VERDICT[e.verdict]}</b><p>{e.summary}</p></div>
      <h3>Every input that was compared</h3>
      <div className="cells" role="img" aria-label={Object.entries(OUTCOME).map(([k, [l]]) => `${l}: ${e.counts[k as keyof typeof OUTCOME]}`).join(", ")}>{e.outcomes.map((o, i) => <i key={i} className={o} title={`Input ${i + 1}: ${OUTCOME[o][0]}`} />)}</div>
      <table className="counts"><tbody>{(Object.keys(OUTCOME) as (keyof typeof OUTCOME)[]).map((k) => <tr key={k}><td><i className={`key ${k}`} />{OUTCOME[k][0]}</td><td className="num">{e.counts[k]}</td><td className="muted">{OUTCOME[k][1]}</td></tr>)}</tbody></table>
      {e.examples.length > 0 && <details open={e.verdict === "failed"}><summary>Inputs worth a look ({e.examples.length})</summary><ul className="notes">{e.examples.map((x, i) => <li key={i}><b>{OUTCOME[x.outcome][0]}.</b> {x.why}{x.args && <code className="proof">{x.args}</code>}</li>)}</ul></details>}
      <div className="bar"><h3>Integrity manifest</h3><div className="acts"><Copy text={JSON.stringify(m, null, 2)} /><button className="small" onClick={save}>Download</button></div></div>
      <div className="scroll"><table className="hashes"><thead><tr><th>File</th><th>SHA-256</th></tr></thead><tbody>{files.map(([f, h]) => <tr key={f}><td>{f}</td><td>{h}</td></tr>)}</tbody></table></div>
      <details><summary>{m.dependencies.length} pinned crates</summary><div className="scroll"><table className="hashes"><thead><tr><th>Crate</th><th>Registry checksum</th></tr></thead><tbody>{m.dependencies.map((d) => <tr key={d.name + d.version}><td>{d.name} {d.version}</td><td>{d.checksum ?? "none"}</td></tr>)}</tbody></table></div></details>
    </>
  );
}

function DriftCheck({ scan }: { scan: Scan }) {
  const [rows, setRows] = useState<Drift | null>(null), [error, setError] = useState("");
  const read = async (f?: File) => {
    setRows(null); setError("");
    if (!f) return;
    try { setRows(await call<Drift>("/api/drift", { project: scan.id, manifest: JSON.parse(await f.text()) })); } catch (e: any) { setError(e instanceof SyntaxError ? "That file is not JSON." : e.message); }
  };
  return (
    <section className="sec-drift" aria-labelledby="drift">
      <div><h2 id="drift">Is an old port still current?</h2><p className="muted">Open a saved manifest. The source you scanned is hashed again and compared with it.</p></div>
      <div><label>Integrity manifest<input type="file" accept=".json,application/json" onChange={(e) => void read(e.target.files?.[0])} /></label>
        <Fail>{error}</Fail>{rows && <ul className="notes" role="status">{rows.map((r) => <li key={r.file}><code>{r.file}</code> <b className={r.state === "unchanged" ? "ok" : "bad"}>{r.state === "unchanged" ? "unchanged since the port" : r.state === "changed" ? "changed: port it again" : "missing from this project"}</b></li>)}</ul>}</div>
    </section>
  );
}
