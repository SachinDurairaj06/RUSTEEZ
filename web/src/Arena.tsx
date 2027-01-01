import { useEffect, useRef, useState } from "react";
import { stream, type BenchCase, type BenchResult, type Scan, type Status } from "./api.ts";
import { Fail, Tabs } from "./ui.tsx";

type Metric = "latency" | "throughput" | "memory";
const fmt = (x: number) => x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e4 ? `${(x / 1e3).toFixed(0)}K` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}K` : x >= 100 ? x.toFixed(0) : x >= 1 ? x.toFixed(1) : x.toPrecision(2);
const time = (x: number) => x >= 1000 ? `${(x / 1000).toFixed(2)} s` : x >= 1 ? `${x.toFixed(x < 10 ? 2 : 1)} ms` : `${(x * 1000).toFixed(0)} µs`;
const rate = (r: BenchResult, ms: number) => (r.items ?? 1) / ms * 1000;
const METRIC: Record<Metric, { of: (r: BenchResult, side: "original" | "rust") => number | null; text: (v: number, r: BenchResult) => string; hint: string }> = {
  latency: { of: (r, s) => r[s].medianMs, text: (v) => time(v), hint: "Median time per call. Shorter is better." },
  throughput: { of: (r, s) => rate(r, r[s].medianMs), text: (v, r) => `${fmt(v)} ${r.unit ?? "calls"}/s`, hint: "Work done per second. Longer is better." },
  memory: { of: (r, s) => r[s].peakKb, text: (v) => `${(v / 1024).toFixed(0)} MB`, hint: "Peak memory of the whole process, interpreter and input data included. Shorter is better." },
};

export function Arena({ scan, status, race, selected }: { scan: Scan; status: Status | null; race: number; selected: string | null }) {
  const [results, setResults] = useState<Record<string, BenchResult>>({}), [errors, setErrors] = useState<Record<string, string>>({}), [running, setRunning] = useState<string | null>(null), [log, setLog] = useState(""), [metric, setMetric] = useState<Metric>("latency"), [table, setTable] = useState(false);
  const stop = useRef(false), started = useRef(0), able = !!status?.toolchain.canLink && scan.canBench;
  const run = async (name: string, custom?: { file: string; function: string; setup: string }) => {
    setRunning(name); setLog("Starting"); setErrors(({ [name]: _, ...rest }) => rest);
    try { const r = await stream<BenchResult>("/api/bench", { project: scan.id, case: name, custom }, setLog); setResults((x) => ({ ...x, [name]: r })); }
    catch (e: any) { setErrors((x) => ({ ...x, [name]: e.message })); }
    finally { setRunning(null); }
  };
  const all = async () => { stop.current = false; for (const c of scan.cases) { if (stop.current) break; await run(c.name); } };
  useEffect(() => { if (race > started.current && able && scan.cases.length) { started.current = race; void all(); } }, [race, able]);
  useEffect(() => () => { stop.current = true; }, []);
  const custom = Object.keys({ ...results, ...errors }).filter((n) => !scan.cases.some((c) => c.name === n)), rows: BenchCase[] = [...scan.cases, ...custom.map((name) => ({ name, file: results[name]?.file ?? "", function: results[name]?.function ?? "" }))];
  const done = Object.values(results), best = [...done].sort((a, b) => b.speedup - a.speedup)[0], host = done[0]?.runtime;
  return (
    <>
      <div className="bar"><h1>Benchmark Arena</h1>{scan.cases.length > 0 && (running ? <button onClick={() => { stop.current = true; }}>Stop after this one</button> : <button className="primary" disabled={!able} onClick={() => void all()}>{done.length ? "Run all again" : "Run all"}</button>)}</div>
      <p className="lead">RUSTEEZ compiles the port, loads it into the original runtime, checks that both versions return the same result, and then times them in separate processes.</p>
      {!scan.canBench && <p className="note">Cloned repositories are analyzed but never run. Clone it yourself and scan the folder to benchmark it.</p>}
      {scan.canBench && status && !status.toolchain.canLink && <p className="note">{status.toolchain.note}</p>}
      {best && <p className="hero"><b>{best.speedup.toFixed(best.speedup < 10 ? 1 : 0)}×</b> {best.speedup >= 1 ? "faster" : "the original speed"}: {best.case}</p>}
      {rows.length > 0 && (
        <section className="panel">
          <div className="bar">
            <Tabs label="Metric" value={metric} set={setMetric} options={[["latency", "Latency"], ["throughput", "Throughput"], ["memory", "Memory"]]} />
            <div className="legend"><span><i className="a" />{host ?? "Original"}</span><span><i className="b" />Rust</span></div>
            <button className="small" aria-pressed={table} onClick={() => setTable(!table)}>{table ? "Show charts" : "Show table"}</button>
          </div>
          <p className="muted">{METRIC[metric].hint}</p>
          {table ? <Table rows={done} /> : <ul className="races">{rows.map((c) => <Race key={c.name} c={c} r={results[c.name]} error={errors[c.name]} metric={metric} log={running === c.name ? log : null} run={able && !running && scan.cases.some((x) => x.name === c.name) ? () => void run(c.name) : null} />)}</ul>}
        </section>
      )}
      {scan.canBench && <Custom scan={scan} disabled={!able || !!running} selected={selected} run={run} />}
    </>
  );
}

function Race({ c, r, error, metric, log, run }: { c: BenchCase; r?: BenchResult; error?: string; metric: Metric; log: string | null; run: (() => void) | null }) {
  const m = METRIC[metric], a = r ? m.of(r, "original") : null, b = r ? m.of(r, "rust") : null, top = Math.max(a ?? 0, b ?? 0);
  return (
    <li>
      <div className="race-head"><div><b>{c.name}</b><small className="mono">{c.file}{c.app ? ` ${c.app.join(" ")}` : c.function ? `::${c.function}` : ""}</small></div>
        {r && <span className="speed">{r.speedup.toFixed(1)}×</span>}
        {r && <span className={r.verified ? "ok" : "bad"} title={r.difference ?? "Both versions returned the same result"}>{r.verified ? "Same result" : "Different result"}</span>}
        {run && <button className="small" onClick={run}>{r ? "Run again" : "Run"}</button>}</div>
      {log !== null && <p className="muted busy" role="status">{log}…</p>}
      {error && <pre className="out">{error}</pre>}
      {r?.difference && <p className="fail">{r.difference}</p>}
      {r && log === null && (a === null || b === null ? <p className="muted">Not measured for whole programs.</p> : (
        <div className="bars">{([["a", a, r.original, r.runtime], ["b", b, r.rust, "Rust"]] as const).map(([k, v, s, who]) => (
          <div key={k} className="track" tabIndex={0} aria-label={`${who}: ${m.text(v, r)}`}>
            <i className={k} style={{ width: `${Math.max(0.4, (v / top) * 100)}%` }} /><span>{m.text(v, r)}</span>
            <div className="tip" role="tooltip"><b>{who}</b><br />Median {time(s.medianMs)}, fastest {time(s.minMs)}<br />{s.samples.length} timed runs{s.peakKb ? <><br />Peak memory {(s.peakKb / 1024).toFixed(0)} MB</> : null}</div>
          </div>))}</div>
      ))}
    </li>
  );
}

function Table({ rows }: { rows: BenchResult[] }) {
  if (!rows.length) return <p className="muted">No results yet.</p>;
  return (
    <div className="scroll"><table><thead><tr><th>Case</th><th className="num">Original</th><th className="num">Rust</th><th className="num">Speedup</th><th className="num">Rust throughput</th><th className="num">Peak memory</th><th>Result</th></tr></thead>
      <tbody>{rows.map((r) => <tr key={r.case}><td>{r.case}</td><td className="num">{time(r.original.medianMs)}</td><td className="num">{time(r.rust.medianMs)}</td><td className="num">{r.speedup.toFixed(1)}×</td><td className="num">{fmt(rate(r, r.rust.medianMs))} {r.unit ?? "calls"}/s</td><td className="num">{r.original.peakKb && r.rust.peakKb ? `${(r.original.peakKb / 1024).toFixed(0)} → ${(r.rust.peakKb / 1024).toFixed(0)} MB` : "–"}</td><td className={r.verified ? "ok" : "bad"}>{r.verified ? "Same" : "Different"}</td></tr>)}</tbody></table></div>
  );
}

function Custom({ scan, disabled, selected, run }: { scan: Scan; disabled: boolean; selected: string | null; run: (name: string, c: { file: string; function: string; setup: string }) => Promise<void> }) {
  const fns = scan.inspection.components.filter((c) => c.portable), [id, setId] = useState(""), [setup, setSetup] = useState("");
  if (!fns.length) return null;
  const c = fns.find((f) => f.id === (id || selected)) ?? fns[0], py = c.file.endsWith(".py");
  return (
    <section className="panel" aria-labelledby="custom">
      <h2 id="custom">Time your own input</h2>
      <p className="muted">This runs the function on your computer with the arguments you enter.</p>
      <form className="row-form" onSubmit={(e) => { e.preventDefault(); void run(`${c.name}(${setup.slice(0, 40)})`, { file: c.file, function: c.name, setup }); }}>
        <label>Function<select value={c.id} onChange={(e) => setId(e.target.value)}>{fns.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.file})</option>)}</select></label>
        <label className="grow">{py ? "Arguments as a Python tuple" : "Arguments as a JavaScript array"}<input className="mono" value={setup} onChange={(e) => setSetup(e.target.value)} placeholder={py ? `("some text " * 10000,)` : `["some text ".repeat(10000)]`} /></label>
        <button disabled={disabled || !setup.trim()}>Run</button>
      </form>
    </section>
  );
}
