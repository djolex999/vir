import { describe, expect, it } from "vitest";
import type { AuditRow, DistilledRow } from "../../src/state/db.js";
import { pickLessons, readPlanFile, renderPlanFile } from "./lessons.js";
import type { Lesson } from "./section.js";

const ROOT = "/vault/vir";
const uuid = (head: string): string => `${head}-0000-4000-8000-000000000000`;

function row(head: string, over: Partial<DistilledRow> = {}): DistilledRow {
  return {
    path: `/transcripts/${uuid(head)}.jsonl`,
    sessionId: uuid(head),
    startedAt: "2026-11-01T10:00:00.000Z",
    category: "gotcha",
    topic: "some topic",
    project: "growthq_us",
    confidence: 0.8,
    content: "## Summary\n\nA made-up note.\n",
    lesson: `lesson ${head}`,
    ...over,
  };
}

function rejected(head: string): AuditRow {
  return {
    path: `/transcripts/${uuid(head)}.jsonl`,
    sessionId: uuid(head),
    verdict: "reject",
    reason: "",
    mergeInto: null,
    auditedAt: "2026-11-02T10:00:00.000Z",
    fresh: true,
  };
}

function pick(
  rows: DistilledRow[],
  over: Partial<Parameters<typeof pickLessons>[0]> = {},
): ReturnType<typeof pickLessons> {
  return pickLessons({
    rows,
    audits: [],
    grounds: [],
    slug: "growthq-us",
    root: ROOT,
    isVerified: () => false,
    exists: () => true,
    ...over,
  });
}

describe("pickLessons", () => {
  it("matches the project by slug, across spellings", () => {
    const rows = [
      row("aaaa1111"),
      row("bbbb2222", { project: "growthq-us" }),
      row("cccc3333", { project: "growthq" }),
    ];
    expect(pick(rows).map((l) => l.id)).toEqual(["aaaa1111", "bbbb2222"]);
  });

  it("leaves out a flagged note, and keeps it when verified", () => {
    const rows = [row("aaaa1111"), row("bbbb2222")];
    const audits = [rejected("aaaa1111")];
    expect(pick(rows, { audits }).map((l) => l.id)).toEqual(["bbbb2222"]);
    expect(pick(rows, { audits, isVerified: () => true }).map((l) => l.id)).toEqual(["aaaa1111", "bbbb2222"]);
  });

  it("leaves out a note whose file is missing", () => {
    const rows = [row("aaaa1111"), row("bbbb2222")];
    expect(pick(rows, { exists: (p) => !p.includes("aaaa1111") }).map((l) => l.id)).toEqual(["bbbb2222"]);
  });

  it("keeps the first of two notes with the same id", () => {
    const rows = [row("aaaa1111", { lesson: "first" }), row("aaaa1111", { lesson: "second" })];
    expect(pick(rows).map((l) => l.text)).toEqual(["first"]);
  });

  it("orders gotchas first, newest first within a category", () => {
    const rows = [
      row("aaaa1111", { category: "tool", startedAt: "2026-12-09T00:00:00.000Z" }),
      row("bbbb2222", { category: "pattern" }),
      row("cccc3333", { startedAt: "2026-10-01T00:00:00.000Z" }),
      row("dddd4444", { startedAt: "2026-12-01T00:00:00.000Z" }),
      row("eeee5555", { category: "decision" }),
      row("ffff6666", { startedAt: null }),
    ];
    expect(pick(rows).map((l) => l.id)).toEqual([
      "dddd4444",
      "cccc3333",
      "ffff6666",
      "eeee5555",
      "bbbb2222",
      "aaaa1111",
    ]);
  });

  it("uses the stored lesson, else the one extracted from the note", () => {
    const content = "## Summary\n\nx\n\n## What Was Learned\n\n- **Never** trust the client's total.\n";
    const rows = [row("aaaa1111"), row("bbbb2222", { lesson: null, content })];
    expect(pick(rows).map((l) => l.text)).toEqual(["lesson aaaa1111", "Never trust the client's total."]);
  });

  it("points at the note in the vault", () => {
    expect(pick([row("aaaa1111")])[0]?.notePath).toBe("/vault/vir/gotchas/some-topic-aaaa1111.md");
  });
});

describe("plan file", () => {
  const L: Lesson[] = [
    { id: "aaaa1111", text: "First lesson." },
    { id: "bbbb2222", text: "Second lesson." },
  ];

  it("reads back what it wrote, minus deleted lines", () => {
    expect(readPlanFile(renderPlanFile("muninn", L))).toEqual(L);
    const trimmed = renderPlanFile("muninn", L)
      .split("\n")
      .filter((l) => !l.includes("aaaa1111"))
      .join("\n");
    expect(readPlanFile(trimmed).map((l) => l.id)).toEqual(["bbbb2222"]);
  });

  it("names the line it can't read", () => {
    expect(() => readPlanFile("# t\n- broken line\n")).toThrow("line 2: not a lesson line");
  });
});
