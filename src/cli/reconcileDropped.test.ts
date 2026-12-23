import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { STATE_PATH, type Config } from "../config.js";
import { StateDb } from "../state/db.js";
import { SubscriptionLimitError } from "../pipeline/subscription.js";
import { runReconcile } from "./reconcile.js";

// `vir reconcile --not-kept`: up to 0.44.1 classify dropped useful sessions and
// recorded no reason. These rows look the same as heuristic-filter skips, so
// the retry has to tell them apart.

const spies = vi.hoisted(() => ({
  distill: vi.fn(async (_parsed: { path: string }): Promise<unknown> => null),
}));

vi.mock("../pipeline/distiller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/distiller.js")>()),
  Distiller: class {
    run = spies.distill;
  },
}));

vi.mock("../pipeline/writer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/writer.js")>()),
  VaultWriter: class {
    write = vi.fn(async (): Promise<string[]> => []);
    flushPendingEmbeddings = vi.fn();
  },
}));

const NOTE = {
  classification: { category: "pattern", topic: "t", project: "demo", confidence: 0.6, themes: [] },
  markdown: "## Summary\nnote",
  lesson: null,
};
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let dir: string;
let cfg: Config;

function withDb<T>(fn: (db: StateDb) => T): T {
  const db = new StateDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// A real transcript. `signal` false = too small for the heuristic filter.
function transcript(n: number, opts: { project?: string; signal?: boolean; ageDays?: number } = {}): string {
  const path = join(dir, opts.project ?? "demo", `${uuid(n)}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  const text = opts.signal === false ? "hi" : "found the root cause and fixed the bug";
  const line = JSON.stringify({
    type: "assistant", sessionId: uuid(n), message: { role: "assistant", content: [{ type: "text", text }] },
  });
  writeFileSync(path, Array.from({ length: opts.signal === false ? 1 : 60 }, () => line).join("\n") + "\n");
  const at = Date.now() / 1000 - (opts.ageDays ?? 1) * 86_400;
  utimesSync(path, at, at);
  return path;
}

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

function dropped(path: string, extra: { hash?: string; skipReason?: "not-kept" } = {}): string {
  withDb((db) =>
    db.record({ path, hash: extra.hash ?? sha(path), skipped: true, notePaths: [], ...(extra.skipReason ? { skipReason: extra.skipReason, skipDetail: "dull" } : {}) }),
  );
  return path;
}

const retried = (): string[] => spies.distill.mock.calls.map((c) => basename(c[0].path, ".jsonl").slice(-2));
const row = (path: string) => withDb((db) => db.getByPath(path));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-dropped-"));
  cfg = {
    vaultPath: join(dir, "vault"), outputDir: "Vir", claudeProjectsDir: dir, provider: "claude-cli",
    filterThreshold: 0.4, filterToolCalls: "moderate", workflowTranscripts: "exclude", agentTranscripts: "exclude",
    projects: { demo: "include", copy: "include", old: "exclude" },
    models: { classify: "claude-haiku-5-5", distill: "claude-sonnet-5" },
  } as unknown as Config;
  withDb((db) => db.reset());
  spies.distill.mockReset();
  spies.distill.mockResolvedValue(NOTE);
  // Skip the 2 s pause between paid calls.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0;
  }) as unknown as typeof setTimeout);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe("vir reconcile --not-kept", () => {
  it("retries a session dropped without a reason and saves its note", async () => {
    const p = dropped(transcript(1));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(retried()).toEqual(["01"]);
    expect(row(p)).toMatchObject({ skipped: 0, content: NOTE.markdown });
  });

  it("does not touch them without the flag", async () => {
    dropped(transcript(1));
    await runReconcile(cfg, { yes: true });
    expect(spies.distill).not.toHaveBeenCalled();
  });

  it("leaves out sessions the free filter skipped, and ones dropped with a reason", async () => {
    dropped(transcript(1, { signal: false }));
    dropped(transcript(2), { skipReason: "not-kept" });
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).not.toHaveBeenCalled();
  });

  it("asks each session only once: a second verdict is recorded with its reason", async () => {
    spies.distill.mockResolvedValue({ notKept: "only a merge" });
    const p = dropped(transcript(1));
    await runReconcile(cfg, { yes: true, notKept: true });
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
    expect(row(p)).toMatchObject({ skipped: 1, skip_reason: "not-kept", skip_detail: "only a merge" });
  });

  it("leaves a transcript that changed since to vir run, which will read the new version", async () => {
    dropped(transcript(1), { hash: "older-version" });
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).not.toHaveBeenCalled();
  });

  it("applies vir run's project filter", async () => {
    dropped(transcript(1, { project: "old" }));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).not.toHaveBeenCalled();
  });

  it("distills a session stored in two folders once", async () => {
    dropped(transcript(1));
    dropped(transcript(1, { project: "copy" }));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
  });

  it("does not offer a second copy after the first got a verdict", async () => {
    spies.distill.mockResolvedValue({ notKept: "only a merge" });
    dropped(transcript(1));
    dropped(transcript(1, { project: "copy" }));
    await runReconcile(cfg, { yes: true, notKept: true });
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
  });

  it("leaves a second copy alone when the first failed: vir reconcile retries that one", async () => {
    spies.distill.mockRejectedValue(new Error("boom"));
    dropped(transcript(1));
    dropped(transcript(1, { project: "copy" }));
    await runReconcile(cfg, { yes: true, notKept: true });
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
  });

  it.each(["rejected_at", "pruned_at"])("does not bring back a note through another copy (%s)", async (column) => {
    const noted = transcript(1);
    withDb((db) =>
      db.record({
        path: noted, hash: sha(noted), skipped: false, notePaths: [], content: "note",
        category: "pattern", topic: "t", project: "demo", confidence: 0.6,
      }),
    );
    const raw = new Database(STATE_PATH);
    raw.prepare(`UPDATE sessions SET ${column} = '2026-12-01' WHERE path = ?`).run(noted);
    raw.close();
    dropped(transcript(1, { project: "copy" }));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).not.toHaveBeenCalled();
  });

  it("still retries a copy when the other one sits in an excluded project", async () => {
    const old = transcript(1, { project: "old" });
    withDb((db) => db.record({ path: old, hash: sha(old), skipped: true, notePaths: [], skipReason: "project-excluded" }));
    dropped(transcript(1));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
  });

  it("takes the oldest first, up to the limit", async () => {
    dropped(transcript(1, { ageDays: 2 }));
    dropped(transcript(2, { ageDays: 20 }));
    dropped(transcript(3, { ageDays: 10 }));
    await runReconcile(cfg, { yes: true, notKept: true, limit: 2 });
    expect(retried()).toEqual(["02", "03"]);
    await runReconcile(cfg, { yes: true, notKept: true, limit: 2 });
    expect(retried()).toEqual(["02", "03", "01"]);
  });

  it("a dry run changes nothing", async () => {
    const p = dropped(transcript(1));
    const gated = dropped(transcript(2, { project: "old" }));
    const before = [row(p), row(gated)];
    await runReconcile(cfg, { dryRun: true, notKept: true });
    expect(spies.distill).not.toHaveBeenCalled();
    expect([row(p), row(gated)]).toEqual(before);
  });

  it("a subscription limit stops the batch and leaves the rest for next time", async () => {
    const a = dropped(transcript(1, { ageDays: 9 }));
    dropped(transcript(2));
    spies.distill.mockRejectedValue(new SubscriptionLimitError("limit", null));
    await runReconcile(cfg, { yes: true, notKept: true });
    expect(spies.distill).toHaveBeenCalledTimes(1);
    expect(row(a)).toMatchObject({ skipped: 1, skip_reason: null });
  });
});
