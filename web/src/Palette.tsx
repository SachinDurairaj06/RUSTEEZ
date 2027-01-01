import { useEffect, useRef, useState } from "react";

export interface Command { label: string; hint: string; run: () => void }

/** Ctrl+K: every view, demo and component by name. */
export function Palette({ commands, close }: { commands: Command[]; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), [q, setQ] = useState(""), [at, setAt] = useState(0);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean), hits = commands.filter((c) => words.every((w) => `${c.label} ${c.hint}`.toLowerCase().includes(w))).slice(0, 9), sel = Math.min(at, hits.length - 1);
  const run = (c?: Command) => { if (c) { close(); c.run(); } };
  return (
    <dialog ref={dialog} className="palette" aria-label="Commands" onClose={close} onClick={(e) => { if (e.target === dialog.current) close(); }}>
      <input className="mono" role="combobox" aria-expanded="true" aria-controls="hits" aria-activedescendant={hits.length ? `hit${sel}` : undefined} aria-label="Search commands" placeholder="Search views, demos and components" autoFocus value={q}
        onChange={(e) => { setQ(e.target.value); setAt(0); }}
        onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setAt((sel + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % Math.max(1, hits.length)); } if (e.key === "Enter") { e.preventDefault(); run(hits[sel]); } }} />
      <ul id="hits" role="listbox" aria-label="Commands">{hits.map((c, i) => <li key={c.label + c.hint} id={`hit${i}`} role="option" aria-selected={i === sel} onMouseMove={() => setAt(i)} onClick={() => run(c)}><span>{c.label}</span><small className="mono">{c.hint}</small></li>)}</ul>
      {!hits.length && <p className="muted pad">No command matches. Scan a project to search its components.</p>}
    </dialog>
  );
}
