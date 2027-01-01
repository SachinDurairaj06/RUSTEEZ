// Runs every kernel in Node and through the compiled port, and reports any difference as JSON.
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import * as idioms from "./idioms.ts";
import * as kernels from "./kernels.ts";

const port = createRequire(import.meta.url)(process.argv[2]);
const S = ["", "a", "the Cat sat", "  two  spaces ", "ÄöÜ ß é", "aaabbc", "x1 y22", "😀 hi", "A-B-C"];
const N = [[], [1], [3, -1, 2], [5, 5, 101.5, 7], [0, 9, 10, 4, 4, -3]];
const X = [0, -0, 0.5, 1.5, 2.5, -0.5, -1.5, 1e-7, 1.5e-6, 123456789, 0.1 + 0.2];
/** Results Rust types cannot hold: the port must throw, never return something else. */
const LOUD: [string, any[]][] = [["rounds", [1e21]], ["rounds", [NaN]], ["rounds", [Infinity]], ["slicing", ["😀 hi", 0, 2]], ["splitJoin", ["😀 hi"]]];
const docs = [
  { id: 1, title: "Rust book", body: "fast code", tags: ["x", "y"], score: 0.9 },
  { id: 2, title: "Dust", body: "the rust", tags: ["x"], score: 0.4 },
  { id: 3, title: "rusty", body: "", tags: [], score: 0.9 },
];
const one = (xs: any[]) => xs.map((x) => [x]);
const CASES: Record<string, any[][]> = {
  tokenize: one(S), buildIndex: [[docs], [[]]], levenshtein: [["kitten", "sitting"], ["", "abc"], ["é", "e"], ["😀a", "a"]],
  search: [[docs, "rust", 2], [docs, "", 5]], fnv: one(S), groupTotals: [[docs]], summarize: [[docs]],
  dot: [[[1, 2], [3, 4]], [[], []]], sumBy: one(N), uniq: [[S]], wc: [[["a", "b", "a", "c", "c", "a"]], [[]]],
  arith: [[7, 2], [-7, 2], [7, -2], [1, 0], [0.1, 0.2], [2 ** 53, 1]], bitops: [[12, 10], [-12, 10], [2 ** 31, 1], [4294967295, 3], [1.9, -1.9]],
  rounds: one(X), minmax: one(N), numText: one([...X, 1e21, -1e300, 5e-324, -0.001, 1.005, NaN, Infinity]),
  slicing: S.filter((s) => !s.includes("😀")).flatMap((s) => [[s, 0, 2], [s, -3, -1], [s, 2, 1], [s, -50, 50]]),
  arrSlice: N.flatMap((n) => [[n, 1, 3], [n, -2, 9], [n, 3, 1]]), texts: one(S),
  finds: S.flatMap((s) => [[s, "a"], [s, " "], [s, "sat"]]), splitJoin: one(S.slice(0, 7)), between: [["hello", 1, 3], ["hello", 3, 1], ["hi", 9, 0]], doWhile: [[0], [9]], sortNums: one(N), sortText: [[S]], reverseWords: [[S]],
  constants: [[1], [101]], slot: [["x"], ["y"], ["lit"], ["z"]], maskOf: [[0], [3], [8]],
  collatz: [[27], [1]], firstBig: N.map((n) => [n, 3]), matrix: [[[[1, 2], [3, 4]], [[0.5, 1], [2, -1]]]], primes: [[1], [50]],
  switcher: [["+", 1, 2], ["-", 1, 2], ["x", 1, 2]], lcg: [[42, 100], [1, 0]], orElse: [[{ a: 1 }, "a"], [{ a: 1 }, "b"]],
  keys: [[{ b: 1, a: 2.5 }], [{}]], someEvery: one(N), stats: one(N), fails: [[4], [-1]], bytes: [[new Float64Array([1, 2.5, 3])], [new Float64Array()]],
};
const call = (f: Function, args: any[]) => { try { return { value: f(...args) }; } catch { return { threw: true }; } };
const bad: string[] = [];
let calls = 0;
const all = [...Object.entries(CASES), ...Object.entries(idioms.CASES).filter(([name]) => !idioms.REFUSED.includes(name))];
for (const [name, runs] of all) for (const args of runs) {
  calls++;
  const a = call(({ ...idioms, ...kernels } as any)[name], args), b = call(port[name], args);
  // -0 and 0 are the same number to every comparison JavaScript code can make except Object.is
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(a, num)), JSON.parse(JSON.stringify(b, num)))) bad.push(`${name}(${JSON.stringify(args)}): Node ${JSON.stringify(a, num)} | Rust ${JSON.stringify(b, num)}`);
}
for (const [name, args] of LOUD) { calls++; if (!("threw" in call(port[name], args))) bad.push(`${name}(${args}) must throw`); }
function num(_: string, v: any) { return typeof v === "number" && !Number.isFinite(v) ? String(v) : v; }
console.log(JSON.stringify({ calls, bad, missing: Object.keys(kernels).filter((k) => !CASES[k]) }));
