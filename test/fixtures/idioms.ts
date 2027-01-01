// Everyday TypeScript, written the way people write it. Each function runs in Node and in Rust on the same input.
export interface User { id: number; name: string; age: number; tags: string[] }
export interface Point { x: number; y: number }

export function countWords(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (let word of text.toLowerCase().split(/\s+/)) {
    word = word.replace(/[^a-z]/g, "");
    if (!word) continue;
    counts[word] = (counts[word] || 0) + 1;
  }
  return counts;
}
export function twoSum(nums: number[], target: number): number[] {
  const seen = new Map<number, number>();
  for (let i = 0; i < nums.length; i++) {
    const j = seen.get(target - nums[i]);
    if (j !== undefined) return [j, i];
    seen.set(nums[i], i);
  }
  return [];
}
export const isPalindrome = (s: string): boolean => {
  const clean = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return clean === clean.split("").reverse().join("");
};
export function movingAverage(xs: number[], k: number): number[] {
  const out: number[] = [];
  let sum = 0;
  xs.forEach((x, i) => {
    sum += x;
    if (i >= k) sum -= xs[i - k];
    out.push(sum / Math.min(i + 1, k));
  });
  return out;
}
export function groupBy(users: User[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const u of users) {
    const key = u.age >= 18 ? "adult" : "minor";
    if (!out[key]) out[key] = [];
    out[key].push(u.name);
  }
  return out;
}
export function bfs(edges: number[][], start: number): number[] {
  const seen = new Set<number>([start]);
  const queue = [start];
  const order: number[] = [];
  while (queue.length > 0) {
    const node = queue.shift()!;
    order.push(node);
    for (const next of edges[node]) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return order;
}
export function lcs(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}
export function binarySearch(xs: number[], x: number): number {
  let lo = 0, hi = xs.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (xs[mid] === x) return mid;
    if (xs[mid] < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
export function quicksort(xs: number[]): number[] {
  if (xs.length <= 1) return xs;
  const [pivot, ...rest] = xs;
  return [...quicksort(rest.filter((x) => x < pivot)), pivot, ...quicksort(rest.filter((x) => x >= pivot))];
}
export function bubble(input: number[]): number[] {
  const xs = [...input];
  for (let i = 0; i < xs.length; i++) for (let j = 0; j < xs.length - i - 1; j++) if (xs[j] > xs[j + 1]) [xs[j], xs[j + 1]] = [xs[j + 1], xs[j]];
  return xs;
}
export function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of query.split("&")) {
    const [key, value] = part.split("=");
    if (value !== undefined) out[key] = value;
  }
  return out;
}
export function confusion(t: number[], p: number[], n: number): number[][] {
  const m: number[][] = [];
  for (let i = 0; i < n; i++) { m.push([]); for (let j = 0; j < n; j++) m[i].push(0); }
  for (let i = 0; i < t.length; i++) m[t[i]][p[i]]++;
  return m;
}
export function topWords(words: string[], n: number): string[] {
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}
export function rank(users: User[]): string[] {
  return [...users].sort((a, b) => b.age - a.age || (a.name < b.name ? -1 : 1)).map((u) => u.name);
}
export function chunk(xs: number[], size: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}
export const flatten = (rows: number[][]): number[] => rows.reduce((acc: number[], r) => acc.concat(r), []);
export const transpose = (m: number[][]): number[][] => m[0].map((_, i) => m.map((row) => row[i]));
export const titleCase = (s: string): string => s.split(" ").map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
export function runLength(s: string): string {
  let out = "", n = 1;
  for (let i = 1; i <= s.length; i++) {
    if (s[i] === s[i - 1]) n++;
    else { out += s[i - 1] + n; n = 1; }
  }
  return out;
}
export function gcd(a: number, b: number): number { while (b !== 0) { const t = b; b = a % b; a = t; } return a; }
export function sieve(limit: number): number[] {
  const flags = new Array(limit + 1).fill(true);
  const out: number[] = [];
  for (let p = 2; p <= limit; p++) {
    if (!flags[p]) continue;
    out.push(p);
    for (let k = p * p; k <= limit; k += p) flags[k] = false;
  }
  return out;
}
export function mandelbrot(w: number, h: number, limit: number): number[] {
  const out: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const cr = (3 * x) / w - 2, ci = (2 * y) / h - 1;
    let zr = 0, zi = 0, n = 0;
    while (n < limit && zr * zr + zi * zi <= 4) { const t = zr * zr - zi * zi + cr; zi = 2 * zr * zi + ci; zr = t; n++; }
    out.push(n);
  }
  return out;
}
export function distances(points: Point[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) out.push(Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y));
  return out;
}
export function centroid(points: Point[]): Point {
  let x = 0, y = 0;
  for (const p of points) { x += p.x; y += p.y; }
  return { x: x / points.length, y: y / points.length };
}
export function validBrackets(s: string): boolean {
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const stack: string[] = [];
  for (const c of s) {
    if ("([{".includes(c)) stack.push(c);
    else if (c in pairs) { if (stack.pop() !== pairs[c]) return false; }
  }
  return stack.length === 0;
}
export function anagrams(words: string[]): string[][] {
  const groups: Record<string, string[]> = {};
  for (const w of words) { const key = w.split("").sort().join(""); (groups[key] ||= []).push(w); }
  return Object.values(groups);
}
export function hash(s: string): number { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h >>> 0; }
export function slugify(s: string): string { return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); }
export function camel(s: string): string { return s.split("_").map((p, i) => (i === 0 ? p : p[0].toUpperCase() + p.slice(1))).join(""); }
export function total(cart: { price: number; qty: number }[]): number { return cart.map((c) => c.price * c.qty).reduce((a, b) => a + b, 0); }
export const adults = (users: User[]): string[] => users.filter((u) => u.age >= 18).map((u) => u.name);
export function tagIndex(users: User[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const u of users) for (const t of u.tags) { if (t in out) out[t].push(u.id); else out[t] = [u.id]; }
  return out;
}
export function argmax(xs: number[]): number { let best = 0; for (let i = 1; i < xs.length; i++) if (xs[i] > xs[best]) best = i; return best; }
export const range = (n: number): number[] => [...Array(n).keys()];
export function findUser(users: User[], id: number): string { const u = users.find((v) => v.id === id); return u ? u.name : "none"; }
export function findUser2(users: User[], id: number): string { return users.find((v) => v.id === id)?.name ?? "none"; }
export function mergeSorted(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) out.push(a[i] <= b[j] ? a[i++] : b[j++]);
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}
export function dedupe(xs: string[]): string[] { return xs.filter((x, i) => xs.indexOf(x) === i); }
export function jaccard(a: string[], b: string[]): number { const x = new Set(a), y = new Set(b); let n = 0; for (const v of x) if (y.has(v)) n++; return n / (x.size + y.size - n); }
export function formatMoney(x: number): string { return `$${x.toFixed(2)}`; }

/** The engine says no to these: rest patterns, assignments inside expressions, optional chaining, and numbers as Map or Set keys. */
export const REFUSED = ["quicksort", "anagrams", "range", "findUser2", "mergeSorted", "twoSum", "bfs"];
const users: User[] = [{ id: 1, name: "Ann", age: 30, tags: ["a", "b"] }, { id: 2, name: "Bo", age: 9, tags: [] }, { id: 3, name: "Cy", age: 30, tags: ["b"] }];
export const CASES: Record<string, any[][]> = {
  countWords: [["The the, end!"], [""]], twoSum: [[[2, 7, 11], 9], [[1], 5]], isPalindrome: [["A man, a plan, a canal: Panama"], ["no"]],
  movingAverage: [[[1, 2, 3, 4], 2], [[], 2]], groupBy: [[users]], bfs: [[[[1, 2], [3], [3], []], 0]], lcs: [["AGGTAB", "GXTXAYB"], ["", "a"]],
  binarySearch: [[[1, 3, 5], 5], [[1], 9], [[], 1]], quicksort: [[[3, 1, 2, 3, -1]], [[]]], bubble: [[[3, 1, 2]], [[]]], parseQuery: [["a=1&b=2&c"], [""]],
  confusion: [[[0, 1, 1], [0, 1, 0], 2]], topWords: [[["a", "b", "b", "c"], 2]], rank: [[users]], chunk: [[[1, 2, 3, 4, 5], 2]], flatten: [[[[1], [], [2, 3]]]],
  transpose: [[[[1, 2], [3, 4]]], [[]]], titleCase: [["hello wORLD  x"]], runLength: [["aaabbc"], [""]], gcd: [[48, 36], [-48, 36], [1.5, 0.5]], sieve: [[30]],
  mandelbrot: [[8, 6, 50]], distances: [[[{ x: 0, y: 0 }, { x: 3, y: 4 }]]], centroid: [[[{ x: 0, y: 0 }, { x: 3, y: 4 }]], [[]]], validBrackets: [["([]{})"], ["(]"], ["(("], [""], [")"]],
  anagrams: [[["eat", "tea", "tan", "ate"]]], hash: [["hello"], [""], ["a longer string that overflows"]], slugify: [["  Hello, World! "], [""]], camel: [["snake_case_name"]],
  total: [[[{ price: 1.5, qty: 2 }, { price: 3, qty: 1 }]], [[]]], adults: [[users]], tagIndex: [[users]], argmax: [[[1, 5, 5, 2]]], range: [[4], [0]],
  findUser: [[users, 2], [users, 9]], findUser2: [[users, 2], [users, 9]], mergeSorted: [[[1, 4], [2, 3, 9]], [[], [1]]], dedupe: [[["a", "b", "a"]]], jaccard: [[["a", "b"], ["b", "c"]]], formatMoney: [[3.14159], [-2.5], [1e21]],
};
