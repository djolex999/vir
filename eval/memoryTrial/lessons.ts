// Which lessons a project gets, and the plan file the owner trims by hand.
import { join } from "node:path";
import { flaggedNotePaths, lessonOf } from "../../src/claude/updater.js";
import { kebab, noteRef, sessionSuffix } from "../../src/pipeline/slug.js";
import type { AuditRow, DistilledRow, GroundRow } from "../../src/state/db.js";
import { type Lesson, parseLine, renderLine } from "./section.js";

export interface PickedLesson extends Lesson {
  notePath: string;
}

const CATEGORY_ORDER = ["gotcha", "decision", "pattern", "tool"];

export function pickLessons(o: {
  rows: DistilledRow[];
  audits: AuditRow[];
  grounds: GroundRow[];
  slug: string;
  root: string;
  isVerified: (r: DistilledRow) => boolean;
  exists: (path: string) => boolean;
}): PickedLesson[] {
  // Same rule as sync-claude: a doubtful note must not load into every session.
  const flagged = flaggedNotePaths(o.audits, o.grounds, o.rows);
  const picked = new Map<string, PickedLesson>();
  const sorted = o.rows
    .filter((r) => kebab(r.project) === o.slug && (!flagged.has(r.path) || o.isVerified(r)))
    .sort(
      (a, b) =>
        CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
        (b.startedAt ?? "").localeCompare(a.startedAt ?? ""),
    );
  for (const r of sorted) {
    const id = sessionSuffix(r.sessionId);
    const notePath = join(o.root, `${noteRef(r)}.md`);
    if (picked.has(id) || !o.exists(notePath)) continue;
    picked.set(id, { id, text: lessonOf(r), notePath });
  }
  return [...picked.values()];
}

export function renderPlanFile(slug: string, lessons: Lesson[]): string {
  return [
    `# Lessons for ${slug}: ${lessons.length}`,
    "> Delete any line you don't want, then run apply.",
    "",
    ...lessons.map(renderLine),
    "",
  ].join("\n");
}

export function readPlanFile(text: string): Lesson[] {
  return text.split("\n").flatMap((line, i) => {
    if (line.trim() === "" || line.startsWith("#") || line.startsWith(">")) return [];
    const lesson = parseLine(line);
    if (lesson === null) throw new Error(`line ${i + 1}: not a lesson line`);
    return [lesson];
  });
}
