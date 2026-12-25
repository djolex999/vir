import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { configExists, loadConfig } from "../config.js";
import { CodeIndex, git } from "../drift/codeIndex.js";
import { repoSlug, runDrift } from "../drift/run.js";
import { readVirVersion } from "../version.js";
import { safeReference } from "./describe.js";
import { scanErrors, type ErrorScan } from "./errors.js";
import { measureInstructions, type InstructionFile } from "./instructions.js";
import { resolveScope } from "./scope.js";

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
  // Commits the last fetch had that this checkout doesn't; null when git can't say.
  behind: number | null;
  scan: ErrorScan;
  instructions: InstructionFile[];
  outdated: OutdatedInstruction[];
}

export interface ReportDeps {
  projectsDir: string;
  home: string;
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

// An old checkout has old instructions, and the page must not pass them off as
// what the team uses. Compares with the last fetch: this makes no network call.
function commitsBehind(checkout: string): number | null {
  for (const base of ["origin/HEAD", "origin/main", "origin/master"]) {
    const n = git(checkout, ["rev-list", "--count", `HEAD..${base}`])?.trim();
    if (n) return Number(n);
  }
  return null;
}

export async function gatherReport(path: string, deps: Partial<ReportDeps> = {}): Promise<ReportData> {
  const { checkout, root } = resolveScope(path);
  const slug = repoSlug(checkout);
  let declared: ReadonlySet<string> | null = null;
  const packages = (): ReadonlySet<string> => {
    if (declared === null) {
      const index = new CodeIndex(checkout);
      declared = new Set([...index.allDeps(), ...index.ownNames()]);
    }
    return declared;
  };
  const scan = await scanErrors(root, deps.projectsDir ?? defaultProjectsDir(), packages);
  // Nothing to report: don't walk a folder that may hold anything.
  const docs = scan.sessions === 0 ? [] : runDrift(checkout).docs;
  return {
    generatedAt: (deps.now ?? new Date()).toISOString(),
    version: readVirVersion(),
    project: slug || basename(root),
    id: `${slug || "project"}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`,
    behind: commitsBehind(checkout),
    scan,
    instructions: measureInstructions(checkout, deps.home ?? homedir(), root),
    outdated: docs.flatMap((d) =>
      d.items.map((i) => ({ doc: safeReference(d.doc), line: i.claim.line, text: safeReference(i.claim.text), detail: safeReference(i.detail), now: i.now === undefined ? null : safeReference(i.now) })),
    ),
  };
}
