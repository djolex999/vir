import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { configExists, loadConfig, STATE_PATH } from "../config.js";
import { git, mainCheckout } from "../drift/codeIndex.js";
import { repoSlug, resolveRepoRoot, runDrift } from "../drift/run.js";
import { StateDb } from "../state/db.js";
import { redact } from "./redact.js";
import { readVirVersion } from "../version.js";
import { scanErrors, type ErrorScan } from "./errors.js";
import { measureInstructions, type InstructionFile } from "./instructions.js";

export interface OutdatedInstruction {
  doc: string;
  line: number;
  text: string;
  detail: string;
  now: string | null;
}

// Also the JSON saved next to the page, so a later run can be compared with it.
export interface ReportData {
  generatedAt: string;
  version: string;
  // Its folder's name, and an id that keeps two projects with that name apart.
  project: string;
  id: string;
  // The checkout the docs were read from. behind: commits the last fetch had
  // that it doesn't; null when git can't say.
  branch: string | null;
  behind: number | null;
  scan: ErrorScan;
  instructions: InstructionFile[];
  outdated: OutdatedInstruction[];
  lessons: { rule: string; sessions: number }[];
}

export interface ReportDeps {
  projectsDir: string;
  home: string;
  statePath: string;
  now: Date;
}

// vir may never have run here: no config means Claude Code's default folder.
function defaultProjectsDir(): string {
  const fallback = join(homedir(), ".claude", "projects");
  if (!configExists()) return fallback;
  try {
    return loadConfig().claudeProjectsDir ?? fallback;
  } catch {
    return fallback;
  }
}

// Rules the user accepted in `vir review`. Optional: no database, no section.
function acceptedRules(statePath: string, project: string): ReportData["lessons"] {
  if (!existsSync(statePath)) return [];
  let db: StateDb | null = null;
  try {
    db = new StateDb(statePath, { readonly: true });
    return db
      .listInsights()
      .filter((i) => i.status === "accepted" && i.scope === `project:${project}`)
      .map((i) => ({ rule: redact(i.rule), sessions: i.sessions }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

// An old checkout has old instructions, and the page must not pass them off as
// what the team uses. Compares with the last fetch: this makes no network call.
function checkoutState(checkout: string): Pick<ReportData, "branch" | "behind"> {
  const branch = git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || null;
  for (const base of ["origin/HEAD", "origin/main", "origin/master"]) {
    const n = git(checkout, ["rev-list", "--count", `HEAD..${base}`])?.trim();
    if (n) return { branch, behind: Number(n) };
  }
  return { branch, behind: null };
}

export async function gatherReport(path: string, deps: Partial<ReportDeps> = {}): Promise<ReportData> {
  const checkout = resolveRepoRoot(path);
  // Sessions and private instruction files belong to the main checkout; the
  // code to compare the docs with is the one the user is standing in.
  const root = mainCheckout(checkout) ?? checkout;
  const slug = repoSlug(checkout);
  const scan = await scanErrors(root, deps.projectsDir ?? defaultProjectsDir());
  // Nothing to report: don't walk a folder that may hold anything.
  const docs = scan.sessions === 0 ? [] : runDrift(checkout).docs;
  return {
    generatedAt: (deps.now ?? new Date()).toISOString(),
    version: readVirVersion(),
    project: slug || basename(root),
    id: `${slug || "project"}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`,
    ...checkoutState(checkout),
    scan,
    instructions: measureInstructions(checkout, deps.home ?? homedir(), root).map((f) => ({ ...f, label: f.label.startsWith("~/.claude/") ? f.label : redact(f.label) })),
    outdated: docs.flatMap((d) =>
      d.items.map((i) => ({ doc: d.doc, line: i.claim.line, text: redact(i.claim.text), detail: redact(i.detail), now: i.now === undefined ? null : redact(i.now) })),
    ),
    lessons: acceptedRules(deps.statePath ?? STATE_PATH, slug),
  };
}
