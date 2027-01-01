import { levenshtein, tokenize } from "./text.ts";

export interface Hit { word: string; distance: number }
export interface Order { region: string; product: string; quantity: number; price: number }
export interface Summary { region: string; revenue: number; units: number; average: number }

/** Typo-tolerant lookup: every vocabulary word within `maxDistance` edits. */
export function fuzzySearch(vocabulary: string[], query: string, maxDistance: number): Hit[] {
  const hits: Hit[] = [];
  for (const word of vocabulary) {
    const distance = levenshtein(word, query);
    if (distance <= maxDistance) hits.push({ word, distance });
  }
  hits.sort((a, b) => a.distance - b.distance || (a.word < b.word ? -1 : 1));
  return hits;
}

/** Token frequencies over all documents. */
export function termFrequencies(docs: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const doc of docs) {
    for (const token of tokenize(doc)) counts[token] = (counts[token] ?? 0) + 1;
  }
  return counts;
}

/** Revenue per region, the classic filter / group / sort transformation. */
export function summarizeOrders(orders: Order[], minQuantity: number): Summary[] {
  const revenue: Record<string, number> = {};
  const units: Record<string, number> = {};
  for (const o of orders) {
    if (o.quantity < minQuantity) continue;
    revenue[o.region] = (revenue[o.region] ?? 0) + o.quantity * o.price;
    units[o.region] = (units[o.region] ?? 0) + o.quantity;
  }
  const rows = Object.entries(revenue).map(([region, total]) => ({
    region,
    revenue: total,
    units: units[region] ?? 0,
    average: total / (units[region] ?? 1),
  }));
  rows.sort((a, b) => b.revenue - a.revenue);
  return rows;
}

/** Nearest neighbours by squared distance over flat vectors. */
export function nearest(vectors: Float64Array, dim: number, query: Float64Array, k: number): number[] {
  const scored: { index: number; distance: number }[] = [];
  const count = Math.floor(vectors.length / dim);
  for (let i = 0; i < count; i++) {
    let distance = 0;
    for (let d = 0; d < dim; d++) {
      const diff = vectors[i * dim + d] - query[d];
      distance += diff * diff;
    }
    scored.push({ index: i, distance });
  }
  scored.sort((a, b) => a.distance - b.distance || a.index - b.index);
  return scored.slice(0, k).map((s) => s.index);
}
