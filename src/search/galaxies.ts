import { CAPTURES_SUBDIR } from "../ingest/capture.js";
import { MEETINGS_SUBDIR } from "../ingest/muninn.js";

// Each ingested source is its own galaxy; everything vir distills is home
// (null). `title` is the vault-relative path every hit carries.
const GALAXIES = new Set<string>([CAPTURES_SUBDIR, MEETINGS_SUBDIR]);
const MAX_PER_GALAXY = 2;
const GUEST_SHARE = 0.4;

export function galaxyOf(title: string): string | null {
  // The folder the note is in: a note still filed under an old vault location
  // has a longer path but is no less a guest.
  const dir = title.split("/").at(-2) ?? "";
  return GALAXIES.has(dir) ? dir : null;
}

// Short, clean captures out-score session notes on almost any question, so one
// ranking would bury the user's own notes. Home keeps its order; a guest only
// takes a place from a home hit it beats. Both lists come in best first.
export function splitGalaxies<T extends { title: string; score: number }>(home: T[], guests: T[], topK: number): T[] {
  const taken: T[] = [];
  const perGalaxy = new Map<string | null, number>();
  for (const g of guests) {
    if (taken.length >= Math.floor(topK * GUEST_SHARE)) break;
    const displaced = home[topK - taken.length - 1];
    if (displaced && displaced.score >= g.score) break;
    const n = perGalaxy.get(galaxyOf(g.title)) ?? 0;
    if (n >= MAX_PER_GALAXY) continue;
    perGalaxy.set(galaxyOf(g.title), n + 1);
    taken.push(g);
  }
  const own = home.slice(0, topK - taken.length);
  // Too few home notes to fill the answer: guests may have the empty places.
  const rest = guests.filter((g) => !taken.includes(g)).slice(0, topK - own.length - taken.length);
  return [...own, ...taken, ...rest];
}
