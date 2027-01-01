import { useEffect, useMemo, useState } from "react";
import { call, type Component, type Scan } from "./api.ts";
import { Code, Priority, Sev, Skeleton, Tabs, langOf, range } from "./ui.tsx";

type Filter = "all" | "worth" | "keep";
const MAX_NODES = 60;

export function Inspector({ scan, selected, select, rustify }: { scan: Scan; selected: string | null; select: (id: string) => void; rustify: (id: string) => void }) {
  const [view, setView] = useState<"list" | "graph">("list"), [filter, setFilter] = useState<Filter>("all"), [cat, setCat] = useState("");
  const all = scan.inspection.components, sel = all.find((c) => c.id === selected) ?? all[0];
  const shown = all.filter((c) => (filter === "all" || (filter === "keep") === (c.priority === "KEEP IN ORIGINAL")) && (!cat || c.category === cat));
  return (
    <>
      <h1>Inspector</h1>
      <div className="bar filters">
        <Tabs label="View" value={view} set={setView} options={[["list", "Components"], ["graph", "Call graph"]]} />
        <Tabs label="Priority" value={filter} set={setFilter} options={[["all", "All"], ["worth", "Worth porting"], ["keep", "Keep"]]} />
        <label className="inline">Category<select value={cat} onChange={(e) => setCat(e.target.value)}><option value="">All</option>{scan.inspection.categories.map((c) => <option key={c}>{c}</option>)}</select></label>
      </div>
      <div className={view === "graph" ? "stack" : "split"}>
        <div>
          {shown.length === 0 && <p className="muted">No component matches these filters.</p>}
          {view === "graph" ? <Graph scan={scan} shown={shown} selected={sel?.id} select={select} /> : shown.length > 0 && (
            <div className="scroll"><table className="pick"><thead><tr><th>Component</th><th>Priority</th><th>Severity</th><th className="num">Est. speedup</th><th>Effort</th></tr></thead>
              <tbody>{shown.map((c) => (
                <tr key={c.id} aria-selected={c.id === sel?.id} onClick={() => select(c.id)}>
                  <td><button className="link mono" onClick={() => select(c.id)}>{c.name}</button><small>{c.category} · {c.file}</small></td>
                  <td><Priority p={c.priority} /></td><td><Sev v={c.severity} /></td><td className="num">{range(c.speedup)}</td><td>{c.effort}</td>
                </tr>))}</tbody></table></div>
          )}
        </div>
        {sel && <Detail key={sel.id} scan={scan} c={sel} rustify={rustify} />}
      </div>
    </>
  );
}

function Detail({ scan, c, rustify }: { scan: Scan; c: Component; rustify: (id: string) => void }) {
  const [src, setSrc] = useState(""), [error, setError] = useState("");
  useEffect(() => { let live = true; call<{ source: string }>(`/api/source?project=${scan.id}&file=${encodeURIComponent(c.file)}`).then((v) => live && setSrc(v.source.split(/\r?\n/).slice(c.line - 1, c.endLine).join("\n")), (e) => live && setError(e.message)); return () => { live = false; }; }, [scan.id, c]);
  const reports = scan.reports.filter((r) => c.members.includes(r.id)), findings = reports.flatMap((r) => r.findings).sort((a, b) => b.points - a.points);
  const keep = c.priority === "KEEP IN ORIGINAL";
  return (
    <aside className="panel detail" aria-label={c.name}>
      <div className="bar"><h2 className="mono">{c.name}</h2><Priority p={c.priority} /></div>
      <p className="muted">{c.category}, <span className="mono">{c.file}:{c.line}</span></p>
      <p>{c.rationale}</p>
      <dl className="facts"><div><dt>Severity</dt><dd>{c.severity}/100</dd></div><div><dt>Growth</dt><dd className="mono">{reports[0]?.complexity ?? "–"}</dd></div><div><dt>Est. speedup</dt><dd>{range(c.speedup)}</dd></div><div><dt>Effort</dt><dd>{c.effort}</dd></div></dl>
      {c.blocker && <p className="note">Blocked by: {c.blocker}</p>}
      <button className={keep ? "" : "primary"} disabled={c.kind === "class"} title={c.kind === "class" ? "Classes with shared state are not ported. Extract the hot method into a function." : undefined} onClick={() => rustify(c.id)}>{keep ? "Rustify anyway" : "Rustify this component"}</button>
      {findings.length > 0 && <><h3>Findings</h3><ul className="findings">{findings.slice(0, 6).map((f, i) => <li key={i}><b>Line {f.line}: {f.title}.</b> {f.why}</li>)}</ul></>}
      {error ? <p className="fail">{error}</p> : !src ? <Skeleton rows={7} /> : <Code code={src} lang={langOf(c.file)} first={c.line} heat={new Set(findings.map((f) => f.line))} />}
    </aside>
  );
}

/** Components in pipeline order from left to right; curves are calls. */
function Graph({ scan, shown, selected, select }: { scan: Scan; shown: Component[]; selected?: string; select: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null), W = 178, H = 40, GX = 54, GY = 12;
  const nodes = shown.slice(0, MAX_NODES), cats = scan.inspection.categories.filter((c) => nodes.some((n) => n.category === c));
  const pos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>(), fill = new Map<string, number>();
    for (const n of nodes) { const r = fill.get(n.category) ?? 0; fill.set(n.category, r + 1); m.set(n.id, { x: cats.indexOf(n.category) * (W + GX) + 2, y: 30 + r * (H + GY) }); }
    return m;
  }, [nodes, cats]);
  const edges = scan.inspection.edges.filter(([a, b]) => pos.has(a) && pos.has(b)), focus = hover ?? selected;
  const near = new Set(hover ? [hover, ...edges.flatMap(([a, b]) => a === hover ? [b] : b === hover ? [a] : [])] : nodes.map((n) => n.id));
  const width = cats.length * (W + GX) - GX + 4, height = Math.max(...[...pos.values()].map((p) => p.y)) + H + 8;
  if (!nodes.length) return null;
  return (
    <div className="scroll graph" tabIndex={0} role="group" aria-label="Call graph">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        <defs><marker id="tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8Z" /></marker></defs>
        {cats.map((c, i) => <text key={c} className="col" x={i * (W + GX) + 2} y="14">{c}</text>)}
        {edges.map(([a, b]) => {
          const p = pos.get(a)!, q = pos.get(b)!, on = a === focus || b === focus, back = q.x <= p.x;
          const x1 = back ? p.x : p.x + W, x2 = back ? q.x + (q.x === p.x ? 0 : W) : q.x, y1 = p.y + H / 2, y2 = q.y + H / 2, bend = q.x === p.x ? -GX * 0.8 : (x2 - x1) / 2;
          return <path key={a + b} className={on ? "edge on" : "edge"} markerEnd="url(#tip)" d={`M${x1} ${y1}C${x1 + bend} ${y1} ${q.x === p.x ? x2 + bend : x2 - bend} ${y2} ${x2} ${y2}`} />;
        })}
        {nodes.map((n) => {
          const p = pos.get(n.id)!;
          return (
            <g key={n.id} className={`node${n.id === selected ? " sel" : ""}${near.has(n.id) ? "" : " dim"}`} transform={`translate(${p.x} ${p.y})`} tabIndex={0} role="button" aria-pressed={n.id === selected} aria-label={`${n.name}, ${n.priority}, severity ${n.severity}`}
              onClick={() => select(n.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(n.id); } }} onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)}>
              <title>{`${n.file}: ${n.priority}, severity ${n.severity}`}</title>
              <rect width={W} height={H} rx="5" /><rect className="level" width={Math.max(3, (W - 2) * n.severity / 100)} height="3" x="1" y={H - 4} rx="1.5" />
              <text x="10" y="18">{n.name.length > 22 ? `${n.name.slice(0, 21)}…` : n.name}</text><text className="sub" x="10" y="31">{n.priority === "KEEP IN ORIGINAL" ? "keep" : `${n.priority.toLowerCase()} · ${n.severity}`}</text>
            </g>
          );
        })}
      </svg>
      {shown.length > MAX_NODES && <p className="muted">Showing the {MAX_NODES} most severe of {shown.length} components. Filter by category to see the others.</p>}
    </div>
  );
}
