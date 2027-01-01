import { useEffect, useState } from "react";
import { call, type Settings, type Status } from "./api.ts";
import { Fail } from "./ui.tsx";

type Provider = Settings["provider"];
const PROVIDERS: [Provider, string, string][] = [
  ["builtin", "Built-in engine only", "Deterministic, offline and free. It refuses code it cannot translate exactly."],
  ["anthropic", "Anthropic Claude", "Handles the code the built-in engine refuses. Sends the component and its file to Anthropic."],
  ["openai", "OpenAI", "The same, through OpenAI or any compatible server."],
  ["ollama", "Ollama", "The same, with a model on your own computer."],
];

export function SettingsTab({ status, refresh }: { status: Status | null; refresh: () => Promise<void> }) {
  if (!status) return <p className="muted">Loading…</p>;
  return <><h1>Settings</h1><div className="cols"><Engine key={JSON.stringify(status.settings)} s={status.settings} refresh={refresh} /><Tools status={status} refresh={refresh} /></div></>;
}

function Engine({ s, refresh }: { s: Settings; refresh: () => Promise<void> }) {
  const [provider, setProvider] = useState(s.provider), cfg = provider === "builtin" ? null : s[provider];
  const [model, setModel] = useState(""), [baseUrl, setBaseUrl] = useState(""), [apiKey, setKey] = useState(""), [message, setMessage] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { setModel(cfg?.model ?? ""); setBaseUrl(cfg && "baseUrl" in cfg ? cfg.baseUrl : ""); setKey(""); setMessage(""); setError(""); }, [provider]);
  const act = async (f: () => Promise<string>) => { setBusy(true); setError(""); setMessage(""); try { setMessage(await f()); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  const save = (extra: object = {}) => call<Settings>("/api/settings", { provider, ...(cfg ? { [provider]: { model, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}), ...extra } } : {}) });
  const dirty = provider !== s.provider || (cfg && (model !== cfg.model || !!apiKey || ("baseUrl" in cfg && baseUrl !== cfg.baseUrl)));
  return (
    <section className="panel" aria-labelledby="ai">
      <h2 id="ai">Porting engine</h2>
      <form onSubmit={(e) => { e.preventDefault(); void act(async () => { await save(); await refresh(); return "Saved."; }); }}>
        <fieldset className="radios"><legend className="sr">Engine</legend>{PROVIDERS.map(([v, t, d]) => <label key={v}><input type="radio" name="provider" checked={provider === v} onChange={() => setProvider(v)} /><span><b>{t}</b><small>{d}</small></span></label>)}</fieldset>
        {cfg && <label>Model<input className="mono" value={model} onChange={(e) => setModel(e.target.value)} required /></label>}
        {cfg && "baseUrl" in cfg && <label>Base URL<input className="mono" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required /></label>}
        {cfg && "hasKey" in cfg && <label>API key<input type="password" autoComplete="off" value={apiKey} onChange={(e) => setKey(e.target.value)} placeholder={cfg.hasKey ? "A key is saved. Leave empty to keep it." : provider === "anthropic" ? "Not needed after `ant auth login`" : ""} /><small>Stored in .rustez/settings.json in your home folder, never sent back to this page.</small></label>}
        <div className="bar actions"><button className="primary" disabled={busy || !dirty}>Save</button>
          {cfg && <button type="button" disabled={busy || !!dirty} title={dirty ? "Save first" : undefined} onClick={() => void act(async () => (await call<{ message: string }>("/api/settings/test", {})).message)}>Test connection</button>}
          {cfg && "hasKey" in cfg && cfg.hasKey && <button type="button" disabled={busy} onClick={() => void act(async () => { await save({ clearKey: true }); await refresh(); return "Key removed."; })}>Remove saved key</button>}</div>
        {message && <p className="ok" role="status">{message}</p>}
        <Fail>{error}</Fail>
      </form>
    </section>
  );
}

function Tools({ status, refresh }: { status: Status; refresh: () => Promise<void> }) {
  const t = status.toolchain, [busy, setBusy] = useState(false), rows: [string, string | null, string][] = [["Rust", t.rustc, "Install it from rustup.rs"], ["Cargo", t.cargo, "Comes with Rust"], ["Linker", t.canLink ? t.toolchain ?? "Default toolchain" : null, "Needed to build and benchmark"], ["Python", t.python, "Needed to scan Python code"], ["Node", t.node, ""]];
  return (
    <section className="panel" aria-labelledby="tools">
      <div className="bar"><h2 id="tools">Toolchain</h2><button className="small" disabled={busy} onClick={() => { setBusy(true); void call("/api/toolchain", {}).then(refresh).finally(() => setBusy(false)); }}>{busy ? "Checking…" : "Check again"}</button></div>
      <table><tbody>{rows.map(([k, v, hint]) => <tr key={k}><th scope="row">{k}</th><td className="mono">{v ?? hint}</td><td className={v ? "ok" : "warn"}>{v ? "Found" : "Missing"}</td></tr>)}</tbody></table>
      <p className="muted">{t.note}</p>
      <p className="muted">RUSTEZ {status.version}, created by Sachin Durairaj.</p>
    </section>
  );
}
