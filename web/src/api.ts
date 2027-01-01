import type { BenchCase, BenchResult } from "../../src/engine/bench.ts";
import type { CompileStatus } from "../../src/engine/crate.ts";
import type { Component } from "../../src/engine/inspect.ts";
import type { Promotion } from "../../src/engine/promote.ts";
import type { Rustified } from "../../src/engine/rustify.ts";
import type { Toolchain } from "../../src/engine/toolchain.ts";
import type { Evidence, Progress, drift } from "../../src/engine/verify.ts";
import type { summary } from "../../src/server/server.ts";
import type { publicSettings } from "../../src/settings.ts";

export type Drift = ReturnType<typeof drift>;
export type { BenchCase, BenchResult, CompileStatus, Component, Evidence, Progress, Promotion, Rustified, Toolchain };
export type Scan = ReturnType<typeof summary>;
export type Settings = ReturnType<typeof publicSettings>;
export type AiResult = Rustified & { check?: CompileStatus };
export interface Status { version: string; toolchain: Toolchain; settings: Settings; demos: { name: string; title: string; description: string; cases: number }[] }
export type Source = { kind: "demo"; name: string } | { kind: "folder"; path: string } | { kind: "git"; url: string } | { kind: "files"; name?: string; files: { file: string; source: string }[] };

const offline = () => new Error("The RUSTEEZ server is not answering. Start it again with `npm start`.");
const post = (path: string, body: unknown) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => { throw offline(); });

export async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = body === undefined ? await fetch(path).catch(() => { throw offline(); }) : await post(path, body);
  const v = await r.json().catch(() => ({ error: `The server answered ${r.status}.` }));
  if (!r.ok) throw new Error(v.error);
  return v;
}

/** Long calls report progress as one JSON object per line. */
export async function stream<T, L = string>(path: string, body: unknown, log: (m: L) => void): Promise<T> {
  const r = await post(path, body);
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error ?? `The server answered ${r.status}.`);
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    rest += value ?? "";
    const lines = rest.split("\n");
    rest = lines.pop()!;
    for (const l of lines) {
      const v = JSON.parse(l);
      if (v.log) log(v.log);
      if (v.error) throw new Error(v.error);
      if ("result" in v) return v.result;
    }
    if (done) throw new Error("The server stopped before it finished.");
  }
}
