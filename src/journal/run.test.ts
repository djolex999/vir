import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../config.js";
import { StateDb } from "../state/db.js";
import { ingestJournal, loadJournalSessions } from "./run.js";

let root: string;
let db: StateDb;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vir-journal-run-"));
  db = new StateDb(join(root, "vir.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("journal: deleted folders that may be excluded ones", () => {
  // None of these folders exist, so their names can't be read back from disk.
  const MAYBE_EXCLUDED = "-gone-app--worktrees-fix-secret";
  const UNDECIDED = "-gone-app--worktrees-fix-login";

  const cfg = (projects: Record<string, "include" | "exclude">) =>
    ConfigSchema.parse({ vaultPath: root, claudeProjectsDir: join(root, "sessions"), provider: "claude-cli", projects });
  const shown = (projects: Record<string, "include" | "exclude">): string[] =>
    loadJournalSessions(cfg(projects), db).map((s) => s.project);

  beforeEach(() => {
    for (const dir of [MAYBE_EXCLUDED, UNDECIDED]) {
      mkdirSync(join(root, "sessions", dir), { recursive: true });
      const line = { type: "user", timestamp: "2026-11-04T10:00:00.000Z", message: { role: "user", content: dir } };
      writeFileSync(join(root, "sessions", dir, "s.jsonl"), JSON.stringify(line));
    }
  });

  it("are not read, while other undecided folders are", () => {
    const summary = ingestJournal(cfg({ secret: "exclude" }), db);
    expect(summary).toMatchObject({ scanned: 2, parsed: 1, skippedExcluded: 1, failed: 0 });
    expect(shown({})).toEqual([UNDECIDED]);
  });

  it("are hidden when they were read before the exclusion", () => {
    ingestJournal(cfg({}), db);
    expect(shown({})).toHaveLength(2);
    expect(shown({ secret: "exclude" })).toEqual([UNDECIDED]);
  });

  it("show once the user includes them by name", () => {
    const projects = { secret: "exclude", [MAYBE_EXCLUDED]: "include" } as const;
    ingestJournal(cfg(projects), db);
    expect(shown(projects)).toContain(MAYBE_EXCLUDED);
  });
});
