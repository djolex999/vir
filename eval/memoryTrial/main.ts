// `npm run memory-trial -- <command>`. Experiment code: never a vir command,
// never shipped (eval/ compiles to eval/dist).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { noteIsVerified } from "../../src/audit/run.js";
import { loadConfig } from "../../src/config.js";
import { vaultRoot } from "../../src/search/retriever.js";
import { StateDb } from "../../src/state/db.js";
import { MEMORY_TRIAL_DIR } from "../paths.js";
import { pickLessons } from "./lessons.js";
import { applyProject, planProject, removeProject, report, TRIAL_PROJECTS, type TrialEnv } from "./trial.js";

const USAGE = `usage: npm run memory-trial -- <command>

  plan <project> [--refresh]   write the lessons to a file you can trim
  apply <project>              add them to the project's MEMORY.md
  report                       count sessions and uses, print the decision
  remove <project>             take everything out again

  projects: ${Object.keys(TRIAL_PROJECTS).join(", ")}
`;

function realEnv(): TrialEnv {
  const cfg = loadConfig();
  const root = vaultRoot(cfg);
  return {
    dataDir: MEMORY_TRIAL_DIR,
    claudeProjectsDir: cfg.claudeProjectsDir ?? join(homedir(), ".claude", "projects"),
    lessons: (slug) => {
      const db = new StateDb(undefined, { readonly: true });
      return pickLessons({
        rows: db.listDistilled(),
        audits: db.listAudits(),
        grounds: db.listGrounds(),
        slug,
        root,
        isVerified: (r) => noteIsVerified(root, r),
        exists: existsSync,
      });
    },
    now: () => new Date(),
  };
}

async function main(): Promise<void> {
  const [cmd = "", slug = ""] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const known = cmd === "report" || (["plan", "apply", "remove"].includes(cmd) && slug in TRIAL_PROJECTS);
  if (!known) {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }
  const env = realEnv();
  if (cmd === "plan") {
    process.stdout.write(`${planProject(env, slug, process.argv.includes("--refresh"))}\n`);
  } else if (cmd === "apply") {
    const { written, dropped } = applyProject(env, slug);
    process.stdout.write(`${slug}: ${written.length} lessons added\n`);
    if (dropped.length > 0) process.stdout.write(`left out, no longer live: ${dropped.join(", ")}\n`);
  } else if (cmd === "remove") {
    removeProject(env, slug);
    process.stdout.write(`${slug}: lessons removed\n`);
  } else {
    process.stdout.write(await report(env));
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`memory-trial: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
