// File work for the memory index trial: plan, apply, remove, report.
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { type PickedLesson, readPlanFile, renderPlanFile } from "./lessons.js";
import { countable, decide, type SessionScan, SessionScanner, type Verdicts, type Window } from "./score.js";
import { foreignLines, insertSection, removeSection, sectionIds } from "./section.js";

// vir project slug → its folder under claudeProjectsDir. Worktrees get their
// own transcript folders (same prefix) but share this one's memory.
export const TRIAL_PROJECTS: Record<string, string> = {
  "growthq-us": "-Users-djmarkovic999-growthq-us",
  muninn: "-Users-djmarkovic999-projects-muninn",
  "pripremi-rs": "-Users-djmarkovic999-projects-pripremi-rs",
};

export interface TrialEnv {
  dataDir: string;
  claudeProjectsDir: string;
  lessons: (slug: string) => PickedLesson[];
  now: () => Date;
}

const manifestSchema = z.record(
  z.string(),
  z.object({ appliedAt: z.string(), removedAt: z.string().nullable(), ids: z.array(z.string()) }),
);
const verdictsSchema = z.object({
  exclude: z.array(z.string()).default([]),
  uses: z.record(z.string(), z.enum(["helpful", "none", "misleading"])).default({}),
});

const UNUSED_SAMPLE = 20;

function memoryPaths(env: TrialEnv, slug: string): { index: string; notes: string } {
  const folder = TRIAL_PROJECTS[slug];
  if (folder === undefined) throw new Error(`unknown project: ${slug}`);
  const memory = join(env.claudeProjectsDir, folder, "memory");
  return { index: join(memory, "MEMORY.md"), notes: join(memory, "vir") };
}

function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
}

// Claude may read the index at any moment: never leave it half-written.
function replaceIndex(path: string, text: string): void {
  const tmp = `${path}.vir-tmp`;
  writeFileSync(tmp, text, { mode: statSync(path).mode });
  renameSync(tmp, path);
}

function backUp(env: TrialEnv, slug: string, step: "apply" | "remove", at: string, raw: string): void {
  const dir = join(env.dataDir, "backup");
  mkdirSync(dir, { recursive: true });
  writePrivate(join(dir, `${slug}-${at.replace(/:/g, "-")}-before-${step}.md`), raw);
}

function readManifest(env: TrialEnv): Record<string, Window> {
  const path = join(env.dataDir, "trial.json");
  return existsSync(path) ? manifestSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : {};
}

function writeManifest(env: TrialEnv, manifest: Record<string, Window>): void {
  writePrivate(join(env.dataDir, "trial.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function readVerdicts(env: TrialEnv): Verdicts {
  const path = join(env.dataDir, "verdicts.json");
  if (!existsSync(path)) return { exclude: [], uses: {} };
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const parsed = verdictsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
  throw new Error(`verdicts.json is not valid at ${where}: ${JSON.stringify(raw)}`);
}

export function planProject(env: TrialEnv, slug: string, refresh: boolean): string {
  memoryPaths(env, slug); // rejects an unknown project
  const path = join(env.dataDir, `plan-${slug}.md`);
  if (existsSync(path) && !refresh) {
    throw new Error(`${path} exists and may hold your edits; pass --refresh to start over`);
  }
  mkdirSync(env.dataDir, { recursive: true });
  writePrivate(path, renderPlanFile(slug, env.lessons(slug)));
  return path;
}

export function applyProject(env: TrialEnv, slug: string): { written: string[]; dropped: string[] } {
  const { index, notes } = memoryPaths(env, slug);
  const manifest = readManifest(env);
  if (manifest[slug] !== undefined) {
    throw new Error(
      `${slug} already has a trial entry, and applying again would lose the sessions counted so far. ` +
        `To start over, run remove, then delete "${slug}" from ${join(env.dataDir, "trial.json")}`,
    );
  }
  if (!existsSync(index)) throw new Error(`no MEMORY.md at ${index}`);
  if (existsSync(notes)) throw new Error(`${notes} already exists`);
  const planPath = join(env.dataDir, `plan-${slug}.md`);
  if (!existsSync(planPath)) throw new Error(`run plan ${slug} first`);

  const planned = readPlanFile(readFileSync(planPath, "utf8"));
  // A note may have been rejected or flagged since the plan was written.
  const live = new Map(env.lessons(slug).map((l) => [l.id, l.notePath]));
  const chosen = planned.filter((l) => live.has(l.id));
  if (chosen.length === 0) throw new Error(`no lessons left in ${planPath}`);
  insertSection(readFileSync(index, "utf8"), chosen); // throws if it won't fit

  // Every refusal is above this line. The index goes last: if something fails
  // before it, Claude sees no change and `remove` clears the rest.
  const appliedAt = env.now().toISOString();
  const ids = chosen.map((l) => l.id);
  writeManifest(env, { ...manifest, [slug]: { appliedAt, removedAt: null, ids } });
  mkdirSync(notes);
  for (const id of ids) copyFileSync(live.get(id) ?? "", join(notes, `${id}.md`));
  // Read again: Claude may have saved a memory while the notes were copied.
  const raw = readFileSync(index, "utf8");
  backUp(env, slug, "apply", appliedAt, raw);
  replaceIndex(index, insertSection(raw, chosen));
  return { written: ids, dropped: planned.filter((l) => !live.has(l.id)).map((l) => l.id) };
}

export function removeProject(env: TrialEnv, slug: string): void {
  const { index, notes } = memoryPaths(env, slug);
  const manifest = readManifest(env);
  const window = manifest[slug];
  if (window === undefined || window.removedAt !== null) throw new Error(`${slug} is not applied`);
  const removedAt = env.now().toISOString();
  if (existsSync(index)) {
    const raw = readFileSync(index, "utf8");
    const next = removeSection(raw);
    if (next !== raw) {
      backUp(env, slug, "remove", removedAt, raw);
      replaceIndex(index, next);
    }
  }
  for (const id of window.ids) rmSync(join(notes, `${id}.md`), { force: true });
  if (existsSync(notes) && readdirSync(notes).length === 0) rmdirSync(notes);
  writeManifest(env, { ...manifest, [slug]: { ...window, removedAt } });
}

async function scanProject(env: TrialEnv, slug: string, window: Window): Promise<SessionScan[]> {
  const folder = TRIAL_PROJECTS[slug];
  if (folder === undefined || !existsSync(env.claudeProjectsDir)) return [];
  const scans: SessionScan[] = [];
  const since = Date.parse(window.appliedAt);
  for (const dir of readdirSync(env.claudeProjectsDir)) {
    if (dir !== folder && !dir.startsWith(`${folder}-`)) continue;
    for (const entry of readdirSync(join(env.claudeProjectsDir, dir), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue; // subfolders hold subagents
      const path = join(env.claudeProjectsDir, dir, entry.name);
      if (statSync(path).mtimeMs < since) continue;
      const scanner = new SessionScanner(entry.name.slice(0, -".jsonl".length), slug);
      for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) scanner.line(line);
      scans.push(scanner.result());
    }
  }
  return scans;
}

function indexStatus(env: TrialEnv, slug: string, window: Window): string {
  if (window.removedAt !== null) return `removed ${window.removedAt}`;
  const { index } = memoryPaths(env, slug);
  if (!existsSync(index)) return "MEMORY.md is gone";
  try {
    const raw = readFileSync(index, "utf8");
    const present = new Set(sectionIds(raw));
    const missing = window.ids.filter((id) => !present.has(id));
    const foreign = foreignLines(raw).length;
    return [
      missing.length === 0 ? "all lessons in place" : `missing from the index: ${missing.join(", ")}`,
      ...(foreign > 0 ? [`${foreign} line(s) of Claude's own inside the section, which remove keeps`] : []),
    ].join("; ");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function evenly<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)]).filter((x) => x !== undefined);
}

export async function report(env: TrialEnv): Promise<string> {
  const manifest = readManifest(env);
  const verdicts = readVerdicts(env);
  const scans = (await Promise.all(Object.entries(manifest).map(([slug, w]) => scanProject(env, slug, w)))).flat();
  const sessions = countable(scans, manifest, verdicts.exclude);
  const removed = new Set(Object.keys(manifest).filter((slug) => manifest[slug]?.removedAt !== null));

  const lines = [`# Memory index trial, ${env.now().toISOString()}`, ""];
  lines.push(`Decision: ${decide(sessions, verdicts, env.now(), removed)}`, `Sessions: ${sessions.length} of 60`, "");
  for (const [slug, window] of Object.entries(manifest)) {
    const own = sessions.filter((s) => s.project === slug);
    const used = own.filter((s) => s.uses.length > 0).length;
    lines.push(`- ${slug}: ${own.length} sessions, ${used} with a use; ${indexStatus(env, slug, window)}`);
  }
  lines.push("", "## Uses", "");
  for (const s of sessions) {
    for (const u of s.uses) {
      const key = `${s.sessionId}:${u.id}`;
      lines.push(`- ${key} (${u.kind}, ${u.at}) — ${verdicts.uses[key] ?? "not judged"}`, `  > ${u.quote}`);
    }
  }
  lines.push("", "## Sessions without a use, to check for missed lessons", "");
  for (const s of evenly(sessions.filter((x) => x.uses.length === 0), UNUSED_SAMPLE)) {
    lines.push(`- ${s.sessionId} (${s.project}) — ${s.firstPrompt}`);
  }
  const text = `${lines.join("\n")}\n`;
  mkdirSync(env.dataDir, { recursive: true });
  writePrivate(join(env.dataDir, "report.md"), text);
  return text;
}
