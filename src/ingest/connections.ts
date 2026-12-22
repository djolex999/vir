import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { kebab } from "../pipeline/slug.js";
import type { VaultWriter } from "../pipeline/writer.js";
import type { EmbeddingRow, StateDb } from "../state/db.js";
import { strongBridges } from "./bridges.js";

// Every ingested note file ends with this block: its galaxy's hub, its project
// and its bridges. It is only in the file, never in the DB content, an
// embedding or the word index, so links can't influence what gets linked.
// Exact shape only: anything else between the markers is the user's text.
const BLOCK =
  /^<!-- vir:connections -->\nCategory: \[\[(?:capture|meeting)\]\](?:\nProject: \[\[[^\]\n]*\]\])?(?:\nConnects to: (.*))?$/gm;

interface LinkedNote {
  content: string; // as ingested; may itself contain something shaped like a block
  source: string;
  project: string | null;
}

function renderBlock(note: LinkedNote, bridges: string | null): string {
  const lines = ["<!-- vir:connections -->", `Category: [[${note.source === "capture" ? "capture" : "meeting"}]]`];
  const project = note.project ? kebab(note.project) : "";
  if (project) lines.push(`Project: [[${project}]]`);
  if (bridges) lines.push(`Connects to: ${bridges}`);
  return lines.join("\n");
}

// vir's own block in a note file: the last one, and only if the file has more
// of them than the ingested text does.
function ownBlock(text: string, content: string): RegExpMatchArray | null {
  const found = [...text.matchAll(BLOCK)];
  return found.length > [...content.matchAll(BLOCK)].length ? (found.at(-1) ?? null) : null;
}

export function bridgesIn(text: string, content: string): string | null {
  return ownBlock(text, content)?.[1] ?? null;
}

// Replace only the block, or add one at the end. Everything else in the file
// is the user's, including edits made since the ingest.
export function setConnections(text: string, note: LinkedNote, bridges: string | null): string {
  const block = renderBlock(note, bridges);
  const own = ownBlock(text, note.content);
  if (own?.index === undefined) return `${text.trimEnd()}\n\n${block}\n`;
  return text.slice(0, own.index) + block + text.slice(own.index + own[0].length);
}

export function stripConnections(text: string): string {
  const last = [...text.matchAll(BLOCK)].at(-1);
  return last?.index === undefined ? text : text.slice(0, last.index) + text.slice(last.index + last[0].length);
}

export interface LinkResult {
  bridges: Array<{ from: string; to: string; strength: number }>;
  updated: number;
  failed: number;
}

// Recompute the bridges and update the note files whose block changed. Free
// and local. A note that can't be compared keeps its links; a file the user
// deleted stays deleted; a file in another vault is never touched.
export function linkGalaxies(db: StateDb, writer: VaultWriter, opts: { dry?: boolean } = {}): LinkResult {
  const root = writer.rootDir;
  const here = (path: string): boolean => !relative(root, path).startsWith("..") && existsSync(path);
  const ingested = db.getMeetingEmbeddings().filter((r) => here(r.filePath));
  const captures = ingested.filter((r) => r.category === "capture");
  const meetings = ingested.filter((r) => r.category === "meeting");
  const home = db.getEmbeddings(root).filter((r) => here(r.filePath));

  const links = new Map<string, string[]>();
  const result: LinkResult = { bridges: [], updated: 0, failed: 0 };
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

  const homeModels = new Set(home.map((r) => r.embeddingModel));
  const compared = new Set(ingested.filter((r) => homeModels.has(r.embeddingModel)).map((r) => r.filePath));
  for (const m of db.listMeetings()) {
    if (!here(m.notePath)) continue;
    try {
      const text = readFileSync(m.notePath, "utf8");
      const bridges = compared.has(m.notePath)
        ? (links.get(m.notePath)?.join(", ") ?? null)
        : bridgesIn(text, m.content);
      const next = setConnections(text, m, bridges);
      if (next === text) continue;
      if (!opts.dry) writeFileSync(m.notePath, next);
      result.updated += 1;
    } catch {
      result.failed += 1; // one unreadable or read-only file must not stop the others
    }
  }
  return result;
}
