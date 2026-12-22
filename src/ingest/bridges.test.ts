import { describe, expect, it } from "vitest";
import { strongBridges } from "./bridges.js";

// Axis 0 is "a dev note", shared by everything; the other axes are topics.
const v = (...topic: number[]): number[] => [1, ...topic];
const row = (id: string, embedding: number[]) => ({ id, embedding });
const other = (n: number) => Array.from({ length: n }, (_, i) => v(0, 0, 0, 0, i % 2 ? 0.1 : -0.1));

describe("strongBridges", () => {
  const home = [row("llm-judge", v(1, 0, 0, 0, 0)), row("payments", v(0, 1, 0, 0, 0)), row("generic", v(0.3, 0.3, 0.3, 0.3, 0)),
    ...other(6).map((e, i) => row(`h${i}`, e))];

  it("links the pair that is unusually close, not everything above a cosine", () => {
    const saved = [row("judge-paper", v(1, 0, 0, 0, 0)), ...other(8).map((e, i) => row(`c${i}`, e))];
    expect(strongBridges(saved, home).map((b) => [b.a.id, b.b.id])).toEqual([["judge-paper", "llm-judge"]]);
  });

  it("uses each note once and does not let a generic note collect links", () => {
    const saved = [row("s1", v(1, 0, 0, 0, 0)), row("s2", v(0.9, 0, 0, 0, 0)), row("s3", v(0, 1, 0, 0, 0)), ...other(8).map((e, i) => row(`c${i}`, e))];
    const out = strongBridges(saved, home);
    expect(new Set(out.map((b) => b.b.id)).size).toBe(out.length);
    expect(out.map((b) => b.b.id)).not.toContain("generic");
    expect(out.map((b) => b.a.id)).toEqual(expect.arrayContaining(["s1", "s3"]));
  });

  it("keeps at most 10% of the smaller side, but at least 3", () => {
    const eye = (i: number, n: number): number[] => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0));
    const many = (n: number, p: string) => Array.from({ length: n }, (_, i) => row(`${p}${i}`, eye(i, 60)));
    expect(strongBridges(many(10, "a"), many(60, "b"))).toHaveLength(3);
    expect(strongBridges(many(60, "a"), many(60, "b"))).toHaveLength(6);
  });

  it("returns nothing when a side is empty", () => {
    expect(strongBridges([], home)).toEqual([]);
    expect(strongBridges(home, [])).toEqual([]);
  });
});
