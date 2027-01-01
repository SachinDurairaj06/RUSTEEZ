// RUSTEEZ Inspector: every function and class of a project as a component with a verdict.
import { TEST_RE } from "./parse.ts";
import type { Module, Type } from "./ir.ts";
import type { FnReport, Profile } from "./analyze.ts";
import { walkT, type Transpiled } from "./transpile.ts";
import { exportBlocker } from "./crate.ts";

export type Priority = "CRITICAL" | "HIGH" | "MEDIUM" | "KEEP IN ORIGINAL";
export interface Component {
  id: string; name: string; file: string; line: number; endLine: number; kind: "function" | "class"; category: string;
  severity: number; priority: Priority; speedup: [number, number] | null; effort: "Automatic" | "Small" | "Medium" | "Large" | "None";
  rationale: string; portable: boolean; blocker: string | null; profile: Profile; members: string[];
}
export interface Inspection { kind: "ml" | "app"; components: Component[]; edges: [string, string][]; categories: string[] }

const ML_LIBS = /^(torch|tensorflow|keras|jax|sklearn|transformers|tokenizers|onnxruntime|xgboost|lightgbm|datasets|@tensorflow|@huggingface|@xenova)/;
type Rule = [string, RegExp, RegExp | null];
const ML_RULES: Rule[] = [
  ["API serving", /\b(serve|server|api|endpoint|route|handler|predict_endpoint|health)\b/, /^(fastapi|flask|starlette|django|uvicorn|express|fastify)/],
  ["Tokenizer", /\b(token|tokens|tokenize|tokenizer|tokenise|bpe|wordpiece|vocab|encode|decode|merge|merges|pairs?)\b/, /^tokenizers/],
  ["Data loader", /\b(load|loader|read|reader|dataset|fetch|download|stream|ingest|batches|batch|corpus)\b/, /^datasets/],
  ["Feature engineering", /\b(feature|features|tfidf|tf|idf|ngram|ngrams|embed|embedding|vectori[sz]e|bucket|scale|hash)\b/, null],
  ["Math / tensor ops", /\b(matmul|matrix|dot|cosine|similarity|distance|softmax|norm|conv|attention|kernel|gradient|pairwise|topk)\b/, null],
  ["Preprocessing / ETL", /\b(clean|preprocess|normali[sz]e|etl|transform|filter|dedupe|dedup|split|strip|prepare|parse|pad|truncate|collate)\b/, null],
  ["Inference", /\b(model|infer|inference|predict|forward|generate|classifier|score)\b/, /^(torch|tensorflow|onnxruntime|transformers|keras|jax)/],
  ["Post-processing", /\b(postprocess|post|rank|rerank|nms|threshold|label|labels|format|aggregate|top)\b/, null],
];
const APP_RULES: Rule[] = [
  ["Router / API", /\b(route|router|handler|endpoint|api|server|controller|middleware)\b/, /^(express|fastify|koa|fastapi|flask|django|http)/],
  ["Data access / cache", /\b(db|database|query|cache|store|repo|repository|save|persist|load|read)\b/, /^(sqlite3|psycopg|pymongo|redis|pg|mongoose|ioredis|sqlalchemy|prisma)/],
  ["Background worker", /\b(worker|queue|job|task|schedule|cron|consumer)\b/, /^(celery|bull|bullmq|rq)/],
  ["Parser", /\b(parse|parser|tokenize|lex|lexer|decode|deserialize|scan|split|extract)\b/, null],
  ["Entry point", /\b(main|cli|run|argv|app)\b/, /^(argparse|click|typer|commander|yargs)/],
  ["Search / index", /\b(search|index|match|fuzzy|levenshtein|rank|lookup|query)\b/, null],
  ["Reporting", /\b(report|render|format|print|summary|summarize|table)\b/, null],
];
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").toLowerCase();

function category(ml: boolean, name: string, file: string, libs: string[], r: { score: number; loopDepth: number }): string {
  let best = "", top = 0;
  const stem = file.split("/").at(-1)!.replace(/\.\w+$/, "");
  for (const [cat, re, lib] of ml ? ML_RULES : APP_RULES) {
    const v = (re.test(words(name)) ? 4 : 0) + (lib && libs.some((l) => lib.test(l)) ? 5 : 0) + (re.test(words(stem)) ? 2 : 0);
    if (v > top) { top = v; best = cat; }
  }
  return best || (r.loopDepth > 0 ? "Compute core" : "Utility");
}

// [one loop, nested loops]. Measured on the demos, end to end including the FFI copy: docs/CALIBRATION.md.
const SPEED: Record<"python" | "js", Partial<Record<Profile, [number, number][]>>> = {
  python: { numeric: [[3, 15], [20, 100]], string: [[2, 8], [5, 20]], collections: [[1, 3], [1.5, 5]], regex: [[1, 3], [1.5, 4]], glue: [[1, 2], [1.5, 4]] },
  js: { numeric: [[1, 2], [1.5, 4]], string: [[1, 2], [1.5, 3]], collections: [[1, 1.5], [1, 2]], regex: [[1, 1.5], [1, 2]], glue: [[1, 1.5], [1, 2]] },
};
const holds = (t: Type, kinds: string[]): boolean => { let hit = false; walkT(t, (x) => { if (kinds.includes(x.t)) hit = true; }); return hit; };

export function inspect(mods: Module[], reports: FnReport[], t: Transpiled): Inspection {
  const ok = mods.filter((m) => !m.error);
  const kind = ok.some((m) => m.imports.some((i) => ML_LIBS.test(i.module))) ? "ml" : "app";
  const components: Component[] = [], owner = new Map<string, string>();
  const libsOf = (rs: FnReport[]) => [...new Set(rs.flatMap((r) => r.libs))];

  const make = (m: Module, id: string, name: string, kindOf: "function" | "class", line: number, endLine: number, rs: FnReport[]): void => {
    rs.forEach((r) => owner.set(r.id, id));
    const lead = [...rs].sort((a, b) => b.score - a.score)[0];
    const deco = [...m.funcs, ...m.classes.flatMap((c) => c.methods)].filter((f) => f.name === name || f.cls === name).flatMap((f) => f.decorators);
    const libs = libsOf(rs).concat(deco.some((d) => /^(app|router|api)\./.test(d)) ? ["fastapi"] : []);
    const score = lead?.score ?? 0, profile = lead?.profile ?? "glue";
    const ported = kindOf === "function" ? t.ported.find((p) => p.id === id) : undefined;
    const blocker = kindOf === "class" ? "class with shared state: extract its hot method into a function first"
      : ported ? exportBlocker(ported, m.lang === "js" ? "napi" : "pyo3", t.records) : t.failed.get(id)?.reason ?? null;
    const portable = !!ported && !blocker;
    const nested = (lead?.effectiveDepth ?? 0) >= 2 || !!lead?.complexity.startsWith("O(2");
    // copying an array of objects out of V8 costs more than one pass over it
    const copies = m.lang === "js" && !nested && !!ported?.params.some((p) => p.type.t === "list" && holds(p.type, ["rec", "dict"]));
    const test = TEST_RE.test(m.file), priority: Priority = test || copies || profile === "native" || profile === "io" || score < 28 ? "KEEP IN ORIGINAL" : score >= 75 ? "CRITICAL" : score >= 50 ? "HIGH" : "MEDIUM";
    const keep = priority === "KEEP IN ORIGINAL", heap = profile === "numeric" && (!ported || [...ported.params.map((p) => p.type), ported.ret].some((x) => x.t !== "str" && holds(x, ["str", "dict", "set"])));
    const speedup = keep ? null : SPEED[m.lang][heap ? "collections" : profile]?.[nested ? 1 : 0] ?? null;
    const loc = endLine - line + 1;
    const effort = keep ? "None" : portable ? "Automatic" : ported ? "Small" : loc > 80 ? "Large" : loc > 30 || kindOf === "class" ? "Medium" : "Small";
    const cat = category(kind === "ml", name, m.file, libs, lead ?? { score: 0, loopDepth: 0 });
    components.push({ id, name, file: m.file, line, endLine, kind: kindOf, category: cat, severity: score, priority, speedup, effort, portable, blocker: keep ? null : blocker, profile, members: rs.map((r) => r.id), rationale: why(m, name, lead, libs, priority, speedup, portable, blocker, cat, copies, test) });
  };
  for (const m of ok) {
    for (const f of m.funcs) make(m, `${m.file}::${f.name}`, f.name, "function", f.line, f.endLine, reports.filter((r) => r.id === `${m.file}::${f.name}`));
    for (const c of m.classes) if (c.methods.length) make(m, `${m.file}::${c.name}`, c.name, "class", c.line, c.endLine, reports.filter((r) => r.file === m.file && r.cls === c.name));
  }
  const edges = new Map<string, [string, string]>();
  for (const r of reports) for (const c of r.calls) { const a = owner.get(r.id), b = owner.get(c); if (a && b && a !== b) edges.set(`${a} ${b}`, [a, b]); }
  const order = (kind === "ml" ? ["Data loader", "Preprocessing / ETL", "Tokenizer", "Feature engineering", "Math / tensor ops", "Compute core", "Inference", "Post-processing", "API serving", "Utility"]
    : ["Entry point", "Router / API", "Parser", "Data access / cache", "Compute core", "Search / index", "Background worker", "Reporting", "Utility"]);
  const kept = (c: Component) => +(c.priority === "KEEP IN ORIGINAL");
  components.sort((a, b) => kept(a) - kept(b) || b.severity - a.severity);
  return { kind, components, edges: [...edges.values()], categories: order.filter((c) => components.some((x) => x.category === c)) };
}

function why(m: Module, name: string, r: FnReport | undefined, libs: string[], p: Priority, s: [number, number] | null, portable: boolean, blocker: string | null, cat: string, copies: boolean, test: boolean): string {
  const host = m.lang === "python" ? "Python" : "JavaScript", bind = m.lang === "python" ? "PyO3" : "NAPI-RS";
  if (!r) return `Keep \`${name}\` in ${host}: it has no executable body to speed up.`;
  if (test) return `Keep \`${name}\` in ${host}. It is test code, which does not run in production.`;
  const lib = libs.find((l) => l !== "fastapi") ?? libs[0];
  if (r.profile === "native") return `Keep \`${name}\` in ${host}. Its heavy work already happens inside ${lib ? `\`${lib}\`` : "a native library"}, so a port would only replace the thin call around it.`;
  if (r.profile === "io") return `Keep \`${name}\` in ${host}. It mostly waits on I/O${lib ? ` (\`${lib}\`)` : ""}, which Rust does not make faster. Move any parsing it does into its own function and port that.`;
  if (copies) return `Keep \`${name}\` in ${host}. It makes one pass over an array of objects, and copying those objects to Rust costs more than the pass itself.`;
  if (p === "KEEP IN ORIGINAL") return r.loopDepth === 0
    ? `Keep \`${name}\` in ${host}. It is glue code with no loop of its own, and crossing the FFI boundary would cost more than it saves.`
    : `Keep \`${name}\` in ${host} for now. It does little work per call; port it only together with a hot caller.`;
  const main = r.findings[0], second = r.findings.find((f) => f !== main && f.kind !== "loop" && f.kind !== "nested-loop");
  const cause = `${main.title.toLowerCase()}${second ? ` and ${second.title.toLowerCase()}` : ""}`;
  const gain = s ? ` Expect roughly ${s[0]}–${s[1]}× on large inputs.` : "";
  if (portable) return `Port this ${cat.toLowerCase()} step to Rust via ${bind}: ${cause}.${gain} The built-in engine can convert it as it is.`;
  return `Worth porting via ${bind}: ${cause}.${gain} The built-in engine stops at: ${blocker}. Refactor that part, or use an AI provider.`;
}
