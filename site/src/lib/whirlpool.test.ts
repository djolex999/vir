import { describe, expect, it } from "vitest";
import { NUMBERS } from "../consts";
import { BANDS, makeDots, radius, type Group } from "./whirlpool";

const counts: Record<Group, number> = {
  notes: NUMBERS.transcriptsNotes,
  empty: NUMBERS.transcriptsEmpty,
  left: NUMBERS.transcriptsLeftOut,
  noise: NUMBERS.transcriptsNoise,
};

describe("whirlpool", () => {
  it("draws exactly one dot per transcript", () => {
    const dots = makeDots(counts);
    expect(dots.length).toBe(NUMBERS.transcriptsSeen);
    for (const g of Object.keys(counts) as Group[]) {
      expect(dots.filter((d) => d.group === g).length).toBe(counts[g]);
    }
  });
  it("is the same picture every time", () => {
    expect(makeDots(counts)[100]).toEqual(makeDots(counts)[100]);
  });
  it("keeps every dot inside its band", () => {
    for (const g of Object.keys(BANDS) as Group[]) {
      expect(radius(g, 0)).toBeCloseTo(BANDS[g][0]);
      expect(radius(g, 1)).toBeCloseTo(BANDS[g][1]);
    }
  });
});
