import { createHash } from "node:crypto";
import { kebab } from "../pipeline/slug.js";
import { checkId, IngestError, splitFrontmatter, str } from "./muninn.js";

// `vir ingest --source capture <file>`: a saved link or note handed over by any
// other app, already summarized by that app, so there is no LLM call.
// Frontmatter: `id` and `title` are required; `date`, `kind`, `project` and
// `url` are optional. The body goes into the vault as given.

export const CAPTURES_SUBDIR = "captures";

export interface CaptureNote {
  id: string;
  title: string;
  date: string | null;
  kind: string;
  project: string | null;
  url: string | null;
  body: string;
}

// These fields land in index.md table rows, wikilink labels and log.md.
function cleanLine(text: string | null): string | null {
  const line = (text ?? "").replace(/[|[\]\r\n]/g, " ").replace(/\s+/g, " ").trim();
  return line.length > 0 ? line : null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.+Z-]*)?$/;

export function parseCaptureNote(raw: string): CaptureNote {
  const split = splitFrontmatter(raw);
  if (!split) throw new IngestError("not a capture note: no YAML frontmatter");
  const { fields, body } = split;
  const id = str(fields.id);
  if (!id) throw new IngestError("capture note has no frontmatter `id`");
  checkId(id);
  const title = cleanLine(str(fields.title));
  const date = str(fields.date);
  if (!title) throw new IngestError("capture note has no frontmatter `title`");
  return {
    id,
    title,
    date: date && ISO_DATE.test(date) ? date : null,
    kind: cleanLine(str(fields.kind)) ?? "capture",
    project: cleanLine(str(fields.project)),
    url: str(fields.url),
    body,
  };
}

// Same rule as meetingSlug: an id that is not already a clean slug gets a hash
// suffix, so two ids can't kebab to one file.
export function captureRelPath(id: string): string {
  const base = kebab(id).slice(0, 80);
  const suffix = createHash("sha256").update(id).digest("hex").slice(0, 8);
  const slug = base === id ? base : `${base.length > 0 ? base : "capture"}-${suffix}`;
  return `${CAPTURES_SUBDIR}/${slug}.md`;
}

// Deterministic for a given note. The source file path stays out: callers hand
// over temp files, and a changing path would force a re-embed every time.
export function buildCaptureNote(note: CaptureNote): string {
  const fm = [
    "---",
    "type: capture",
    `id: ${JSON.stringify(note.id)}`,
    `kind: ${JSON.stringify(note.kind)}`,
    `title: ${JSON.stringify(note.title)}`,
  ];
  if (note.date) fm.push(`date: ${JSON.stringify(note.date)}`);
  if (note.project) fm.push(`project: ${JSON.stringify(note.project)}`);
  if (note.url) fm.push(`url: ${JSON.stringify(note.url)}`);
  fm.push("---", "");
  const body = note.body.trim();
  const heading = body.startsWith("# ") ? "" : `# ${note.title}\n\n`;
  return `${fm.join("\n")}${heading}${body}\n`;
}
