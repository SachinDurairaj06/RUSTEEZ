// Provider settings: saved by the Studio in ~/.rusteez/settings.json, or taken from the environment / .env.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Provider = "builtin" | "anthropic" | "openai" | "ollama";
export interface Settings {
  provider: Provider;
  anthropic: { apiKey: string; model: string };
  openai: { apiKey: string; model: string; baseUrl: string };
  ollama: { model: string; baseUrl: string };
}

const home = () => process.env.RUSTEEZ_HOME || join(homedir(), ".rusteez");
const path = () => join(home(), "settings.json");

export function loadSettings(): Settings {
  const env = process.env;
  const base: Settings = {
    provider: (["builtin", "anthropic", "openai", "ollama"] as const).find((p) => p === env.RUSTEEZ_PROVIDER) ?? "builtin",
    anthropic: { apiKey: env.ANTHROPIC_API_KEY ?? "", model: env.RUSTEEZ_ANTHROPIC_MODEL || "claude-opus-5-6" },
    openai: { apiKey: env.OPENAI_API_KEY ?? "", model: env.RUSTEEZ_OPENAI_MODEL || "gpt-5", baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1" },
    ollama: { model: env.RUSTEEZ_OLLAMA_MODEL || "qwen2.5-coder", baseUrl: env.OLLAMA_HOST || "http://127.0.0.1:11434" },
  };
  if (!existsSync(path())) return base;
  let saved: any = {};
  try { saved = JSON.parse(readFileSync(path(), "utf8")); } catch { return base; }
  const over = <T extends object>(a: T, b: any): T => ({ ...a, ...Object.fromEntries(Object.entries(b ?? {}).filter(([k, v]) => k in a && typeof v === "string" && v)) });
  return { provider: saved.provider ?? base.provider, anthropic: over(base.anthropic, saved.anthropic), openai: over(base.openai, saved.openai), ollama: over(base.ollama, saved.ollama) };
}

/** Merge a change from the UI. An empty key field means "keep the saved key"; `clearKey` removes it. */
export function saveSettings(change: any): Settings {
  let saved: any = {};
  try { saved = JSON.parse(readFileSync(path(), "utf8")); } catch { /* first save */ }
  if (["builtin", "anthropic", "openai", "ollama"].includes(change?.provider)) saved.provider = change.provider;
  for (const p of ["anthropic", "openai", "ollama"] as const) {
    const c = change?.[p];
    if (!c) continue;
    const to = saved[p] ??= {};
    for (const k of ["model", "baseUrl"]) if (typeof c[k] === "string") to[k] = c[k].trim();
    if (to.baseUrl && !/^https?:\/\//.test(to.baseUrl)) throw new Error("The base URL must start with http:// or https://");
    if (typeof c.apiKey === "string" && c.apiKey.trim()) to.apiKey = c.apiKey.trim();
    if (c.clearKey) delete to.apiKey;
  }
  mkdirSync(home(), { recursive: true });
  writeFileSync(path(), JSON.stringify(saved, null, 2), { mode: 0o600 });
  return loadSettings();
}

/** What the browser may see: never the keys. */
export function publicSettings(s: Settings) {
  return {
    provider: s.provider,
    anthropic: { model: s.anthropic.model, hasKey: !!s.anthropic.apiKey },
    openai: { model: s.openai.model, baseUrl: s.openai.baseUrl, hasKey: !!s.openai.apiKey },
    ollama: { model: s.ollama.model, baseUrl: s.ollama.baseUrl },
  };
}
