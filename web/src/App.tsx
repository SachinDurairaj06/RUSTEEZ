import { useCallback, useEffect, useState } from "react";
import { ArrowsLeftRight, GearSix, MagnifyingGlass, ShieldCheck, Timer, TreeStructure } from "@phosphor-icons/react";
import { call, type Scan, type Source, type Status } from "./api.ts";
import { Arena } from "./Arena.tsx";
import { Inspector } from "./Inspector.tsx";
import { Cursor } from "./Cursor.tsx";
import { Palette, type Command } from "./Palette.tsx";
import { Scanner } from "./Scanner.tsx";
import { Security } from "./Security.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { Studio } from "./Studio.tsx";
import { Fail } from "./ui.tsx";

const TABS = [["scan", "Scanner", MagnifyingGlass], ["inspect", "Inspector", TreeStructure], ["rustify", "Rustify & Diff", ArrowsLeftRight], ["arena", "Benchmark Arena", Timer], ["security", "Security console", ShieldCheck], ["settings", "Settings", GearSix]] as const;
export type Tab = (typeof TABS)[number][0];
const fromHash = (): Tab => TABS.find(([t]) => `#${t}` === location.hash)?.[0] ?? "scan";

export function App() {
  const [tab, setTab] = useState<Tab>(fromHash), [status, setStatus] = useState<Status | null>(null), [scan, setScan] = useState<Scan | null>(null);
  const [busy, setBusy] = useState(""), [error, setError] = useState(""), [selected, select] = useState<string | null>(null), [race, setRace] = useState(0), [lens, setLens] = useState(() => localStorage.getItem("rusteez.cursor") !== "off"), [open, setOpen] = useState(false);
  const go = useCallback((t: Tab) => { location.hash = t; setTab(t); window.scrollTo(0, 0); }, []);
  const refresh = useCallback(() => call<Status>("/api/status").then(setStatus, (e) => setError(e.message)), []);
  useEffect(() => { void refresh(); const f = () => setTab(fromHash()); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, [refresh]);

  const load = useCallback(async (source: Source, label: string, thenRace = false) => {
    setBusy(label); setError("");
    try {
      const s = await call<Scan>("/api/scan", { source });
      setScan(s); select(s.inspection.components[0]?.id ?? null);
      if (thenRace) { setRace((n) => n + 1); go("arena"); }
    } catch (e: any) { setError(e.message); } finally { setBusy(""); }
  }, [go]);
  // the security console has its own look, so that evidence is never mistaken for an ordinary result
  useEffect(() => { document.documentElement.dataset.theme = tab === "security" ? "secure" : "studio"; }, [tab]);
  useEffect(() => { localStorage.setItem("rusteez.cursor", lens ? "on" : "off"); }, [lens]);
  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen((o) => !o); } }; addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const commands: Command[] = [
    ...TABS.map(([t, l]) => ({ label: `Go to ${l}`, hint: "view", run: () => go(t) })),
    ...(status?.demos ?? []).map((d) => ({ label: `Scan demo: ${d.title}`, hint: d.name, run: () => { go("scan"); void load({ kind: "demo", name: d.name }, "Scanning"); } })),
    { label: `Turn the glass cursor ${lens ? "off" : "on"}`, hint: "appearance", run: () => setLens(!lens) },
    ...(scan?.inspection.components ?? []).flatMap((c) => [{ label: `Inspect ${c.name}`, hint: c.file, run: () => { select(c.id); go("inspect"); } }, ...(c.portable ? [{ label: `Verify ${c.name}`, hint: c.file, run: () => { select(c.id); go("security"); } }] : [])]),
  ];
  const rustify = (id: string) => { select(id); go("rustify"); };

  const need = <div className="empty"><h2>Nothing scanned yet</h2><p>Scan a demo, a folder, a repository or pasted code to fill this tab.</p><button className="primary" onClick={() => go("scan")}>Open the Scanner</button></div>;
  return (
    <div className="app">
      <header className="side">
        <div className="brand"><img src="/logo.svg" alt="" width="30" height="30" /><span>RUSTEEZ</span></div>
        <nav aria-label="Main">{TABS.map(([t, l, Icon]) => <button key={t} aria-current={t === tab ? "page" : undefined} onClick={() => go(t)}><Icon size={18} aria-hidden /><span>{l}</span>{t === "inspect" && scan ? <small>{scan.inspection.components.length}</small> : null}</button>)}</nav>
        <button className="palette-key" onClick={() => setOpen(true)}><span>Commands</span><kbd>Ctrl K</kbd></button>
      </header>
      <main>
        <Fail>{error}</Fail>
        {tab === "scan" && <Scanner status={status} scan={scan} busy={busy} load={load} inspect={(id) => { select(id); go("inspect"); }} go={go} />}
        {tab === "inspect" && (scan ? <Inspector key={scan.id} scan={scan} selected={selected} select={select} rustify={rustify} /> : need)}
        {tab === "rustify" && (scan ? <Studio key={scan.id} scan={scan} selected={selected} select={select} status={status} go={go} /> : need)}
        {/* stays mounted so that running benchmarks survive a tab change */}
        <div hidden={tab !== "arena"}>{scan ? <Arena key={scan.id} scan={scan} status={status} race={race} selected={selected} /> : need}</div>
        <div hidden={tab !== "security"}>{scan ? <Security key={scan.id} scan={scan} status={status} selected={selected} select={select} /> : need}</div>
        {tab === "settings" && <SettingsTab status={status} refresh={refresh} />}
      </main>
      <footer className="status">
        {status && <span className={status.toolchain.canLink ? "ok" : "warn"}><i className="dot" />{status.toolchain.canLink ? status.toolchain.rustc?.split(" (")[0] : "Rust toolchain missing"}</span>}
        {status?.toolchain.python && <span>{status.toolchain.python}</span>}
        {scan && <span title={scan.source}>{scan.name}, {scan.files.length} {scan.files.length === 1 ? "file" : "files"}</span>}
        {busy && <span className="busy" role="status">{busy}</span>}
        <span className="end">RUSTEEZ {status?.version}</span>
      </footer>
      {open && <Palette commands={commands} close={() => setOpen(false)} />}
      {lens && <Cursor />}
    </div>
  );
}
