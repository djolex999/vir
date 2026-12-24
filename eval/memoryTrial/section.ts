// Memory index trial (docs/superpowers/specs/2026-12-24-memory-index-trial-design.md).
// The section vir adds to a project's MEMORY.md. Claude Code owns that file, so
// everything here is reversible: remove(insert(raw)) is raw, byte for byte, and
// a line Claude wrote inside the section survives remove.
import { VIR_END, VIR_START } from "../../src/claude/updater.js";

export interface Lesson {
  id: string; // 8 hex characters, the note's session suffix
  text: string;
}

export const HEADING = "## Lessons from past sessions (vir)";
const INSTRUCTION =
  "If one applies to your task, open its note before relying on it, and cite it in your reply as `vir:<id>`.";

// Claude Code loads the first 200 lines or 25KB. Stay clear of both, so Claude
// still has room for its own memories.
const MAX_BYTES = 22_528;
const MAX_LINES = 180;

const LINE = /^- (.+) \[([0-9a-f]{8})\]\(vir\/\2\.md\)$/;

export function renderLine(l: Lesson): string {
  return `- ${l.text} [${l.id}](vir/${l.id}.md)`;
}

export function parseLine(line: string): Lesson | null {
  const m = LINE.exec(line);
  return m?.[1] !== undefined && m[2] !== undefined ? { id: m[2], text: m[1] } : null;
}

export function renderSection(lessons: Lesson[]): string {
  return [VIR_START, HEADING, INSTRUCTION, ...lessons.map(renderLine), VIR_END].join("\n");
}

// Offsets of the section, markers included. A marker counts only when it is
// alone on its line.
function findSection(raw: string): { from: number; to: number } | null {
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const line of raw.split("\n")) {
    if (line === VIR_START) starts.push(offset);
    if (line === VIR_END) ends.push(offset + line.length);
    offset += line.length + 1;
  }
  if (starts.length === 0 && ends.length === 0) return null;
  const [from] = starts;
  const [to] = ends;
  if (starts.length !== 1 || ends.length !== 1 || from === undefined || to === undefined || to < from) {
    throw new Error("VIR markers in MEMORY.md are damaged");
  }
  return { from, to };
}

export function insertSection(raw: string, lessons: Lesson[]): string {
  if (findSection(raw) !== null) throw new Error("MEMORY.md already has a vir section");
  const next = `${raw}\n${renderSection(lessons)}\n`;
  if (Buffer.byteLength(next) > MAX_BYTES) throw new Error("the index would be over 22KB: delete some lessons");
  if (next.split("\n").length - 1 > MAX_LINES) throw new Error("the index would be over 180 lines: delete some lessons");
  return next;
}

// Lines between the markers that vir didn't write: our section ends the file, so
// a memory Claude appends to the list can land above the closing marker.
export function foreignLines(raw: string): string[] {
  const section = findSection(raw);
  if (section === null) return [];
  const ours = new Set([VIR_START, HEADING, INSTRUCTION, VIR_END]);
  return raw
    .slice(section.from, section.to)
    .split("\n")
    .filter((line) => line.trim() !== "" && !ours.has(line) && parseLine(line) === null);
}

export function removeSection(raw: string): string {
  const section = findSection(raw);
  if (section === null) return raw;
  // Cut the newline insertSection put on each side, too.
  const before = raw.slice(0, section.from).replace(/\n$/, "");
  const kept = foreignLines(raw).map((line) => `${line}\n`);
  const after = kept.join("") + raw.slice(section.to).replace(/^\n/, "");
  const glued = before.length > 0 && !before.endsWith("\n") && after.length > 0;
  return glued ? `${before}\n${after}` : before + after;
}

export function sectionIds(raw: string): string[] {
  const section = findSection(raw);
  if (section === null) return [];
  return raw
    .slice(section.from, section.to)
    .split("\n")
    .flatMap((line) => parseLine(line)?.id ?? []);
}
