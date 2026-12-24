import { describe, expect, it } from "vitest";
import { VIR_END, VIR_START } from "../../src/claude/updater.js";
import {
  foreignLines,
  HEADING,
  insertSection,
  type Lesson,
  parseLine,
  removeSection,
  renderLine,
  renderSection,
  sectionIds,
} from "./section.js";

const L: Lesson[] = [
  { id: "aaaa1111", text: "Run the migration before the API: it reads the new column." },
  { id: "bbbb2222", text: "`foo()` must be awaited [see docs](x)." },
];

describe("memory trial section", () => {
  it("renders the agreed copy between the markers", () => {
    expect(renderSection(L).split("\n")).toEqual([
      VIR_START,
      HEADING,
      "If one applies to your task, open its note before relying on it, and cite it in your reply as `vir:<id>`.",
      "- Run the migration before the API: it reads the new column. [aaaa1111](vir/aaaa1111.md)",
      "- `foo()` must be awaited [see docs](x). [bbbb2222](vir/bbbb2222.md)",
      VIR_END,
    ]);
  });

  it.each(["- [A](a.md) — one\n", "- [A](a.md) — one", ""])("insert then remove is byte-identical: %j", (raw) => {
    expect(removeSection(insertSection(raw, L))).toBe(raw);
  });

  it("keeps text Claude added below the section, on its own line", () => {
    expect(removeSection(insertSection("- one", L) + "- two\n")).toBe("- one\n- two\n");
    expect(removeSection(insertSection("- one\n", L) + "- two\n")).toBe("- one\n- two\n");
  });

  it("loses no text when the blank line before the section is gone", () => {
    const edited = insertSection("- one\n", L).replace("\n\n<!-- VIR:START", "\n<!-- VIR:START");
    expect(removeSection(edited)).toBe("- one"); // same text as inserting into "- one", so the newline can't be recovered
  });

  it("keeps a memory Claude wrote inside the section, and names it", () => {
    const edited = insertSection("- one\n", L).replace(VIR_END, `- [New](new.md) — hook\n${VIR_END}`);
    expect(foreignLines(edited)).toEqual(["- [New](new.md) — hook"]);
    expect(removeSection(edited)).toBe("- one\n- [New](new.md) — hook\n");
    expect(removeSection(`${edited}- two\n`)).toBe("- one\n- [New](new.md) — hook\n- two\n");
    expect(foreignLines(insertSection("- one\n", L))).toEqual([]);
  });

  it("leaves an index without a section alone", () => {
    expect(removeSection("- one\n")).toBe("- one\n");
    expect(sectionIds("- one [aaaa1111](vir/aaaa1111.md)\n")).toEqual([]);
  });

  it("refuses a second section", () => {
    expect(() => insertSection(insertSection("", L), L)).toThrow("already has a vir section");
  });

  it.each([`${VIR_START}\n- x\n`, `- x\n${VIR_END}\n`, `${VIR_END}\n${VIR_START}\n`])(
    "refuses damaged markers: %j",
    (raw) => {
      expect(() => removeSection(raw)).toThrow("damaged");
      expect(() => insertSection(raw, L)).toThrow("damaged");
    },
  );

  it("ignores a marker quoted inside a line", () => {
    const raw = `- vir writes \`${VIR_START}\` blocks\n`;
    expect(removeSection(insertSection(raw, L))).toBe(raw);
  });

  it("refuses an index over 22,528 bytes or 180 lines", () => {
    expect(() => insertSection("x".repeat(22_500), L)).toThrow("22KB");
    expect(() => insertSection("x\n".repeat(178), L)).toThrow("180 lines");
  });

  it("round-trips a line and reports the ids still present", () => {
    expect(L.map(renderLine).map(parseLine)).toEqual(L);
    expect(parseLine("- text without a link")).toBeNull();
    expect(parseLine("- mismatched [aaaa1111](vir/bbbb2222.md)")).toBeNull();
    const raw = insertSection("", L)
      .split("\n")
      .filter((l) => !l.includes("aaaa1111"))
      .join("\n");
    expect(sectionIds(raw)).toEqual(["bbbb2222"]);
  });
});
