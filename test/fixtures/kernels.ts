export interface Doc { id: number; title: string; body: string; tags: string[]; score: number }
interface Hit { id: number; score: number; title: string }

export function tokenize(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) cur += text[i];
    else if (c >= 65 && c <= 90) cur += String.fromCharCode(c + 32);
    else if (cur.length > 0) { out.push(cur); cur = ""; }
  }
  if (cur) out.push(cur);
  return out;
}
export function buildIndex(docs: Doc[]): Record<string, number[]> {
  const index: Record<string, number[]> = {};
  docs.forEach((d, i) => {
    for (const t of tokenize(d.title + " " + d.body)) {
      if (!index[t]) index[t] = [];
      index[t].push(i);
    }
  });
  return index;
}
export function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  let prev = new Array(n + 1).fill(0);
  let curr = new Array(n + 1).fill(0);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}
export function search(docs: Doc[], query: string, limit: number): Hit[] {
  const q = tokenize(query);
  const hits: Hit[] = [];
  for (const d of docs) {
    let score = 0;
    for (const w of tokenize(d.title)) {
      for (const t of q) {
        const dist = levenshtein(t, w);
        if (dist <= 1) score += dist === 0 ? 3 : 1.5;
      }
    }
    if (score > 0) hits.push({ id: d.id, score: score * d.score, title: d.title });
  }
  hits.sort((a, b) => b.score - a.score || a.id - b.id);
  return hits.slice(0, limit);
}
export function fnv(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
export function groupTotals(rows: Doc[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) for (const t of r.tags) out[t] = (out[t] ?? 0) + r.score;
  return out;
}
export const summarize = (docs: Doc[]) => docs.filter((d) => d.score > 0.5).map((d) => ({ id: d.id, label: `${d.title.toUpperCase()} (${d.score.toFixed(2)})`, n: d.tags.length }));
export function dot(a: number[], b: number[]) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
export function sumBy(xs: number[]) { return xs.map((x) => x * 2).reduce((a, x) => a + x, 0); }
export function uniq(ws: string[]) { const seen = new Set<string>(); const out: string[] = []; for (const w of ws) { if (!seen.has(w)) { seen.add(w); out.push(w); } } return out.sort(); }
export function wc(ws: string[]) { const m = new Map<string, number>(); for (const w of ws) m.set(w, (m.get(w) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => `${w}=${n}`); }

export function arith(a: number, b: number): number[] { return [a + b, a - b, a * b, a / b, a % b, a ** 2, -a]; }
export function bitops(a: number, b: number): number[] { return [a & b, a | b, a ^ b, a << 3, a >> 2, a >>> 1, ~a]; }
export function rounds(x: number): number[] { return [Math.round(x), Math.floor(x), Math.ceil(x), Math.trunc(x), Math.abs(x), Math.sign(x)]; }
export function minmax(xs: number[]): number[] { return [Math.max(...xs), Math.min(...xs)]; }
export function numText(x: number): string { return `${x}|${x.toFixed(2)}|${String(x)}`; }
export function slicing(s: string, a: number, b: number): string[] { return [s.slice(a, b), s.slice(a), s.substring(0, 2), s.charAt(1)]; }
export function between(s: string, a: number, b: number): string { const lo = Math.abs(a), hi = Math.abs(b); return s.substring(lo, hi); }
export function doWhile(n: number): number { let k = 0; do { k++; n = Math.floor(n / 2); } while (n > 0); return k; }
export function arrSlice(xs: number[], a: number, b: number): number[][] { return [xs.slice(a, b), xs.slice(a), xs.slice()]; }
export function texts(s: string): string[] { return [s.trim(), s.toLowerCase(), s.toUpperCase(), s.repeat(2), s.padStart(8, "*"), s.padEnd(8)]; }
export function finds(s: string, t: string): number[] { return [s.indexOf(t), s.includes(t) ? 1 : 0, s.startsWith(t) ? 1 : 0, s.endsWith(t) ? 1 : 0, s.split(t).length]; }
export function splitJoin(s: string): string { return s.split(" ").filter((w) => w.length > 1).map((w) => w[0].toUpperCase() + w.slice(1)).join("-"); }
export function sortNums(xs: number[]): number[] { const a = xs.slice(); a.sort((x, y) => x - y); return a; }
export function sortText(xs: string[]): string[] { return [...xs].sort(); }
export function reverseWords(xs: string[]): string[] { const a = [...xs]; a.reverse(); return a; }
export function collatz(n: number): number { let steps = 0; while (n !== 1) { n = n % 2 === 0 ? n / 2 : 3 * n + 1; steps++; } return steps; }
export function firstBig(xs: number[], limit: number): number { for (const x of xs) { if (x > limit) return x; } return -1; }
export function matrix(a: number[][], b: number[][]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < a.length; i++) {
    const row: number[] = [];
    for (let j = 0; j < b[0].length; j++) { let s = 0; for (let k = 0; k < b.length; k++) s += a[i][k] * b[k][j]; row.push(s); }
    out.push(row);
  }
  return out;
}
export function primes(n: number): number[] {
  const out: number[] = [];
for (let i = 2; i <= n; i++) { let prime = true; for (let j = 2; j * j <= i; j++) { if (i % j === 0) { prime = false; break; } } if (prime) out.push(i); }
  return out;
}
export function switcher(op: string, a: number, b: number): number { switch (op) { case "+": return a + b; case "-": return a - b; default: return 0; } }
export function lcg(seed: number, n: number): number { let s = seed; for (let i = 0; i < n; i++) s = (s * 1103515245 + 12345) % 2147483648; return s; }
export function orElse(d: Record<string, number>, k: string): number { return d[k] ?? -1; }
export function keys(d: Record<string, number>): string[] { return Object.keys(d).map((k) => `${k}:${d[k]}`); }
export function someEvery(xs: number[]): boolean[] { return [xs.some((x) => x > 3), xs.every((x) => x > 0)]; }
export function stats(xs: number[]): { mean: number; max: number; n: number } { let s = 0; let max = -Infinity; for (const x of xs) { s += x; if (x > max) max = x; } return { mean: s / xs.length, max, n: xs.length }; }
export function fails(x: number): number { if (x < 0) throw new Error("negative"); return Math.sqrt(x); }
export function bytes(data: Float64Array): number { let s = 0; for (let i = 0; i < data.length; i++) s += data[i]; return s; }
const DEPTH = 100;
const MAX = DEPTH;
const SLOT = "$" + "proto";
const WORDS = ["a", "b"];
const LITERAL = "lit";
export function constants(x: number): string[] { return x > MAX ? WORDS : [SLOT, `${MAX}`, WORDS[0]]; }
export function slot(name: string): string { if (name === "x") return SLOT; return name === LITERAL ? LITERAL + LITERAL.length : name === "z" ? LITERAL : name; }
export function maskOf(bits: number): number { return (0xff << (8 - bits)) & 0xff; }
