/** Deterministic inputs for the Benchmark Arena. */
export function makeWords(n: number): string[] {
  const syllables = ["ra", "to", "mi", "ne", "lo", "ka", "shi", "ver", "don", "el", "qua", "trix"];
  return Array.from({ length: n }, (_, i) => {
    let word = "";
    for (let x = i * 7919 + 13, j = 0; j < 4; j++) {
      word += syllables[x % syllables.length];
      x = Math.floor(x / syllables.length) + i;
    }
    return word;
  });
}
export function makeDocs(n: number): string[] {
  const words = makeWords(400);
  return Array.from({ length: n }, (_, i) => Array.from({ length: 80 }, (_, j) => words[(i * 31 + j * 17) % words.length]).join(i % 3 === 0 ? ", " : " "));
}
export function makeVectors(n: number, dim: number): Float64Array {
  return Float64Array.from({ length: n * dim }, (_, i) => ((i * 48271) % 1000) / 1000);
}
export function makeOrders(n: number) {
  const regions = ["north", "south", "east", "west"];
  return Array.from({ length: n }, (_, i) => ({ region: regions[i % 4], product: "p" + (i % 50), quantity: i % 9, price: (i % 400) / 4 }));
}
