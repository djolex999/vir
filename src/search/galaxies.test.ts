import { describe, expect, it } from "vitest";
import { galaxyOf, splitGalaxies } from "./galaxies.js";

const h = (title: string, score: number) => ({ title, score });
const home = (n: number, from = 0.7) => Array.from({ length: n }, (_, i) => h(`patterns/p${i}`, from - i * 0.01));
const caps = (n: number, from = 0.9) => Array.from({ length: n }, (_, i) => h(`captures/c${i}`, from - i * 0.01));
const titles = (xs: Array<{ title: string }>): string[] => xs.map((x) => x.title);

describe("galaxyOf", () => {
  it("still knows a note whose path points at an old vault", () => {
    expect(galaxyOf("../../old/vir/meetings/x")).toBe("meetings");
  });
  it("knows ingested folders and treats the rest as home", () => {
    expect(["captures/x", "meetings/x", "patterns/x", "articles/x"].map(galaxyOf)).toEqual(["captures", "meetings", null, null]);
  });
});

describe("splitGalaxies", () => {
  it("puts home first and gives guests at most two places each", () => {
    expect(titles(splitGalaxies(home(8), caps(8), 5))).toEqual(["patterns/p0", "patterns/p1", "patterns/p2", "captures/c0", "captures/c1"]);
  });
  it("shares the guest places between galaxies by score, never more than 40%", () => {
    const guests = [h("meetings/m0", 0.95), ...caps(3, 0.9), h("meetings/m1", 0.5)];
    expect(titles(splitGalaxies(home(8), guests, 5)).slice(3)).toEqual(["meetings/m0", "captures/c0"]);
    expect(splitGalaxies(home(10), caps(9), 10).filter((x) => galaxyOf(x.title)).length).toBe(2);
  });
  it("leaves out guests that are weaker than the home results they would replace", () => {
    expect(titles(splitGalaxies(home(8), caps(3, 0.4), 5))).toEqual(titles(home(5)));
  });
  it("fills empty places with guests, and changes nothing without guests", () => {
    expect(splitGalaxies(home(1), caps(8), 5)).toHaveLength(5);
    expect(splitGalaxies(home(8), [], 5)).toEqual(home(5));
    expect(splitGalaxies(home(3), caps(3), 1)).toEqual(home(1));
  });
});
