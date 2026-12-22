import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { kebab } from "../pipeline/slug.js";
import type { VaultWriter } from "../pipeline/writer.js";
import type { EmbeddingRow, StateDb } from "../state/db.js";
import { strongBridges } from "./bridges.js";

// Every ingested note file ends with this block: its galaxy's hub, its project
// and its bridges. It is only in the file. The DB content and the vector stay
// as ingested, so a new link never means re-embedding.
const MARKER = "<!-- vir:connections -->";
const BRIDGES = "Connects to: ";

export function withConnections(
  content: string,
  note: { source: string; project: string | null },
  bridges: string | null,
): string {
  const lines = [MARKER, `Category: [[${note.source === "capture" ? "capture" : "meeting"}]]`];
  const project = note.project ? kebab(note.project) : "";
  if (project) lines.push(`Project: [[${project}]]`);
  if (bridges) lines.push(BRIDGES + bridges);
  return `${content.trimEnd()}\n\n${lines.join("\n")}\n`;
}

// The links a file has now, so a re-ingest doesn't drop them. The last marker
// is ours: text above it is the note, which may contain anything.
export function currentBridges(path: string): string | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const at = text.lastIndexOf(MARKER);
  if (at === -1) return null;
  const line = text.slice(at).split("\n").find((l) => l.startsWith(BRIDGES));
  return line ? line.slice(BRIDGES.length) : null;
}

export interface LinkResult {
  bridges: Array<{ from: string; to: string; strength: number }>;
  updated: number;
}

// Recompute the bridges and rewrite the note files whose block changed. Free
// and local. A note without a vector keeps its links; a file the user deleted
// stays deleted.
export function linkGalaxies(db: StateDb, writer: VaultWriter, opts: { dry?: boolean } = {}): LinkResult {
  const root = writer.rootDir;
  const ingested = db.getMeetingEmbeddings();
  const captures = ingested.filter((r) => r.category === "capture");
  const meetings = ingested.filter((r) => r.category === "meeting");
  const home = db.getEmbeddings(root);

  const links = new Map<string, string[]>();
  const result: LinkResult = { bridges: [], updated: 0 };
  const join = (from: EmbeddingRow[], to: EmbeddingRow[]): void => {
    // Vectors from different models can't be compared
    for (const model of new Set(from.map((r) => r.embeddingModel))) {
      const same = (r: EmbeddingRow): boolean => r.embeddingModel === model;
      for (const { a, b, strength } of strongBridges(from.filter(same), to.filter(same))) {
        const label = b.topic.replace(/[|[\]\r\n]/g, " ").replace(/\s+/g, " ").trim();
        const target = `[[${relative(root, b.filePath).replace(/\.md$/, "")}|${label}]]`;
        links.set(a.filePath, [...(links.get(a.filePath) ?? []), target]);
        result.bridges.push({ from: a.topic, to: b.topic, strength });
      }
    }
  };
  join(captures, home);
  join(meetings, home);
  join(captures, meetings);

  const computed = new Set(home.length > 0 ? ingested.map((r) => r.filePath) : []);
  for (const m of db.listMeetings()) {
    if (!existsSync(m.notePath)) continue;
    const bridges = computed.has(m.notePath) ? (links.get(m.notePath)?.join(", ") ?? null) : currentBridges(m.notePath);
    const next = withConnections(m.content, m, bridges);
    if (readFileSync(m.notePath, "utf8") === next) continue;
    result.updated += 1;
    if (!opts.dry) writeFileSync(m.notePath, next);
  }
  return result;
}
