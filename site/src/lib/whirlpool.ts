// Geometry of the hero: one dot per transcript, sorted from rim to core by what
// became of it. Pure, so the counts can be tested against the figures.

export type Group = "notes" | "empty" | "left" | "noise";

export interface Dot {
  group: Group;
  /** arm angle plus scatter, radians */
  a: number;
  /** position inside the group's band, 0 = inner edge */
  u: number;
  speed: number;
  /** 0..1, staggers the intro */
  delay: number;
}

/** Inner and outer radius of each band; areas roughly match the counts. */
export const BANDS: Record<Group, readonly [number, number]> = {
  notes: [0.03, 0.34],
  empty: [0.36, 0.45],
  left: [0.46, 0.55],
  noise: [0.57, 1],
};

/** How far an arm turns per unit of ln(r). Negative winds inward clockwise. */
export const TWIST = -2.6;
const ARMS = 3;

// Small deterministic generator: the picture is the same on every visit.
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeDots(counts: Record<Group, number>): Dot[] {
  const rand = rng(7);
  const dots: Dot[] = [];
  for (const group of ["noise", "left", "empty", "notes"] as const) {
    for (let i = 0; i < counts[group]; i += 1) {
      const arm = (Math.floor(rand() * ARMS) * 2 * Math.PI) / ARMS;
      // Three quarters sit near an arm, the rest fill the water between.
      const near = rand() < 0.74;
      const scatter = near ? (rand() + rand() + rand() - 1.5) * 0.5 : rand() * 2 * Math.PI;
      dots.push({ group, a: arm + scatter, u: rand(), speed: 0.7 + rand() * 0.6, delay: rand() });
    }
  }
  return dots;
}

/** Radius for a position in a band, uniform by area so no ring looks denser. */
export function radius(group: Group, u: number): number {
  const [r0, r1] = BANDS[group];
  return Math.sqrt(r0 * r0 + (r1 * r1 - r0 * r0) * u);
}
