import { cosineSimilarity } from "../search/embedder.js";

export interface Bridge<A, B> {
  a: A;
  b: B;
  strength: number;
}

// Calibrated 2026-12-22 on one vault (106 captures x 345 session notes, nomic):
// 0.10 is about where matches stop looking deliberate. docs/superpowers/specs/2026-12-22-galaxies-design.md
const MIN_STRENGTH = 0.1;

// The unusually close pairs between two galaxies. Plain cosine is useless here:
// two dev notes score 0.6+ whatever they say, and a generic note is close to
// everything. So subtract how close each note is to the whole other side, and
// let each note be used once.
export function strongBridges<A extends { embedding: number[] }, B extends { embedding: number[] }>(
  as: A[],
  bs: B[],
): Bridge<A, B>[] {
  if (as.length === 0 || bs.length === 0) return [];
  const sim = as.map((a) => bs.map((b) => cosineSimilarity(a.embedding, b.embedding)));
  const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;
  const rowMean = sim.map(mean);
  const colMean = bs.map((_, j) => mean(sim.map((r) => r[j] ?? 0)));
  const all = mean(rowMean);

  const pairs: Array<{ i: number; j: number; strength: number }> = [];
  sim.forEach((r, i) =>
    r.forEach((s, j) => {
      const strength = s - (rowMean[i] ?? 0) - (colMean[j] ?? 0) + all;
      if (strength >= MIN_STRENGTH) pairs.push({ i, j, strength });
    }),
  );
  pairs.sort((x, y) => y.strength - x.strength || x.i - y.i || x.j - y.j);

  const max = Math.max(3, Math.floor(Math.min(as.length, bs.length) / 10));
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const out: Bridge<A, B>[] = [];
  for (const { i, j, strength } of pairs) {
    if (out.length >= max) break;
    const a = as[i];
    const b = bs[j];
    if (!a || !b || usedA.has(i) || usedB.has(j)) continue;
    usedA.add(i);
    usedB.add(j);
    out.push({ a, b, strength });
  }
  return out;
}
