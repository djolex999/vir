import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSlug } from "../pipeline/writer.js";
import Database from "better-sqlite3";
import { MAX_DISTILL_ATTEMPTS, StateDb } from "./db.js";

const LONG_TOPIC =
  "Prompt Injection Is Self Inflicted In User Scoped Endpoints Everywhere";

describe("StateDb.getEmbeddings path reconstruction", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reconstructs the writer's exact note path for a >50-char topic", () => {
    const sessionId = "aaaa1111-bbbb-cccc";
    db.record({
      path: `/proj/${sessionId}.jsonl`,
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "note body",
      category: "pattern",
      topic: LONG_TOPIC,
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-05-01T10:00:00.000Z",
    });
    db.storeEmbedding(sessionId, [0.1, 0.2, 0.3], { model: "nomic-embed-text", dim: 768 });

    const rows = db.getEmbeddings("/vault/vir");

    expect(rows).toHaveLength(1);
    expect(rows[0]?.filePath).toBe(
      `/vault/vir/patterns/${makeSlug(LONG_TOPIC, sessionId)}.md`,
    );
  });
});

describe("StateDb.record error lifecycle", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a successful distill clears a previously recorded error", () => {
    const path = "/proj/sess.jsonl";
    db.record({ path, hash: "h1", skipped: false, notePaths: [], error: "fetch failed" });
    expect(db.listDistilled().find((r) => r.path === path)).toBeUndefined();

    db.record({
      path,
      hash: "h2",
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "## Summary\nrecovered",
      category: "pattern",
      topic: "Recovered",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-07-01T00:00:00.000Z",
    });
    // error must be gone: listDistilled filters `error IS NULL`, so a stale
    // error would make a good note invisible to rewrites and summaries.
    expect(db.listDistilled().find((r) => r.path === path)?.content).toContain("recovered");
  });
});

describe("StateDb.isArticleProcessed", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a clean row with the same hash is processed; a changed hash is not", () => {
    db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, notePath: "/vault/vir/articles/a.md" });
    expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(true);
    expect(db.isArticleProcessed("/clips/a.md", "h2")).toBe(false);
  });

  it("an errored row is not processed, so the same bytes are retried", () => {
    db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: "claude-cli limit" });
    expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(false);

    // A later success clears the error (direct assignment in the upsert).
    db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, notePath: "/vault/vir/articles/a.md" });
    expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(true);
  });

  it("a skipped row stays processed (skip is final for those bytes)", () => {
    db.recordArticle({ path: "/clips/thin.md", hash: "h1", skipped: true });
    expect(db.isArticleProcessed("/clips/thin.md", "h1")).toBe(true);
  });

  it(`stops retrying the same bytes after ${MAX_DISTILL_ATTEMPTS} consecutive errors`, () => {
    for (let i = 1; i < MAX_DISTILL_ATTEMPTS; i++) {
      db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: `fail ${i}` });
      expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(false);
    }
    db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: "fail last" });
    expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(true);
  });

  it("a changed file starts the count over", () => {
    for (let i = 0; i < MAX_DISTILL_ATTEMPTS; i++) {
      db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: "fail" });
    }
    expect(db.isArticleProcessed("/clips/a.md", "h2")).toBe(false);
    db.recordArticle({ path: "/clips/a.md", hash: "h2", skipped: false, error: "fail again" });
    expect(db.isArticleProcessed("/clips/a.md", "h2")).toBe(false);
  });

  it("a success resets the count", () => {
    for (let i = 1; i < MAX_DISTILL_ATTEMPTS; i++) {
      db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: "fail" });
    }
    db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, notePath: "/vault/vir/articles/a.md" });
    for (let i = 1; i < MAX_DISTILL_ATTEMPTS; i++) {
      db.recordArticle({ path: "/clips/a.md", hash: "h1", skipped: false, error: "fail" });
    }
    expect(db.isArticleProcessed("/clips/a.md", "h1")).toBe(false);
  });
});

describe("StateDb doc attempts on a pre-attempts schema", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("migrates articles and pdfs, and an old errored row is retried", () => {
    const path = join(dir, "vir.db");
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE articles (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0, note_path TEXT, error TEXT,
        content TEXT, category TEXT, title TEXT, url TEXT, author TEXT,
        published TEXT, confidence REAL, distilled_at TEXT, embedding TEXT
      );
      CREATE TABLE pdfs (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0, note_path TEXT, error TEXT,
        content TEXT, category TEXT, title TEXT, pages INTEGER,
        confidence REAL, distilled_at TEXT, embedding TEXT
      );
      INSERT INTO articles (path, hash, processed_at, skipped, error)
        VALUES ('/clips/old.md', 'h1', '2026-09-01T00:00:00Z', 0, 'limit');
      INSERT INTO pdfs (path, hash, processed_at, skipped, error)
        VALUES ('/papers/old.pdf', 'h1', '2026-09-01T00:00:00Z', 0, 'limit');
    `);
    raw.close();

    const db = new StateDb(path);
    try {
      expect(db.isArticleProcessed("/clips/old.md", "h1")).toBe(false);
      expect(db.isPdfProcessed("/papers/old.pdf", "h1")).toBe(false);
      db.recordArticle({ path: "/clips/old.md", hash: "h1", skipped: false, error: "again" });
      expect(db.isArticleProcessed("/clips/old.md", "h1")).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("StateDb repair: notes hidden by a filter or low-confidence skip", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function distilled(db: StateDb, path: string): void {
    db.record({
      path,
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "## Summary\nkept",
      category: "pattern",
      topic: "Kept",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-07-01T00:00:00.000Z",
    });
  }

  it("un-hides only rows that can only be victims of the old skip overwrite", () => {
    const path = join(dir, "vir.db");
    const db = new StateDb(path);
    distilled(db, "/p/victim.jsonl");
    distilled(db, "/p/gated.jsonl");
    distilled(db, "/p/errored.jsonl");
    db.record({ path: "/p/never.jsonl", hash: "h1", skipped: true, notePaths: [] });
    db.close();

    // Shapes left behind by earlier versions, written with raw SQL.
    const raw = new Database(path);
    raw.exec(`
      UPDATE sessions SET skipped = 1, note_paths = '[]' WHERE path = '/p/victim.jsonl';
      UPDATE sessions SET skipped = 1, skip_reason = 'project-excluded' WHERE path = '/p/gated.jsonl';
      UPDATE sessions SET skipped = 1, error = 'boom' WHERE path = '/p/errored.jsonl';
    `);
    raw.close();

    const reopened = new StateDb(path);
    try {
      const served = reopened.listDistilled().map((r) => r.path);
      expect(served).toEqual(["/p/victim.jsonl"]);
      expect(reopened.getByPath("/p/gated.jsonl")?.skipped).toBe(1);
      expect(reopened.getByPath("/p/errored.jsonl")?.skipped).toBe(1);
      expect(reopened.getByPath("/p/never.jsonl")?.skipped).toBe(1);
    } finally {
      reopened.close();
    }
  });
});

describe("StateDb.recordError — hash records on success, never on attempt", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const success = (path: string, hash: string) =>
    db.record({
      path,
      hash,
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "## Summary\ngood note",
      category: "pattern",
      topic: "T",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-07-01T00:00:00.000Z",
    });

  it("a failed re-distill preserves the last successful hash — the session stays eligible for vir run", () => {
    const path = "/proj/sess.jsonl";
    success(path, "h1");
    db.recordError(path, "h2", "fetch failed");
    // The changed transcript (h2) must NOT read as processed, or run skips it forever.
    expect(db.isProcessed(path, "h2")).toBe(false);
    const r = db.getByPath(path);
    expect(r?.content).toBe("## Summary\ngood note");
    expect(r?.error).toBe("fetch failed");
  });

  it("a first-attempt failure inserts the row with the error (content null → reconcile-eligible)", () => {
    db.recordError("/proj/new.jsonl", "h1", "boom");
    const r = db.getByPath("/proj/new.jsonl");
    expect(r?.error).toBe("boom");
    expect(r?.content).toBeNull();
  });

  it("clearError resurfaces surviving content in listDistilled (source-gone rescue)", () => {
    const path = "/proj/gone.jsonl";
    success(path, "h1");
    db.recordError(path, "h2", "fetch failed");
    expect(db.listDistilled().find((r) => r.path === path)).toBeUndefined();
    db.clearError(path);
    expect(db.listDistilled().find((r) => r.path === path)?.content).toContain("good note");
  });
});

describe("StateDb attempts counter — retry bound", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordError increments attempts; retryExhausted flips at MAX_DISTILL_ATTEMPTS", () => {
    const path = "/proj/flaky.jsonl";
    expect(db.retryExhausted(path)).toBe(false);
    db.recordError(path, "h1", "boom 1");
    db.recordError(path, "h1", "boom 2");
    expect(db.retryExhausted(path)).toBe(false);
    db.recordError(path, "h1", "boom 3");
    expect(db.retryExhausted(path)).toBe(true);
  });

  it("a successful distill resets attempts to zero", () => {
    const path = "/proj/flaky.jsonl";
    db.recordError(path, "h1", "boom 1");
    db.recordError(path, "h1", "boom 2");
    db.recordError(path, "h1", "boom 3");
    db.record({
      path,
      hash: "h2",
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "## Summary\nrecovered",
      category: "pattern",
      topic: "T",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-07-01T00:00:00.000Z",
    });
    expect(db.retryExhausted(path)).toBe(false);
  });
});

describe("StateDb project skip reasons", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("record stores a skip reason and getByPath returns it", () => {
    db.record({
      path: "/p/a.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "project-excluded",
    });
    expect(db.getByPath("/p/a.jsonl")?.skip_reason).toBe("project-excluded");
  });

  it("a project-excluded row is NOT processed — flipping to include re-distills it", () => {
    db.record({
      path: "/p/a.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "project-excluded",
    });
    expect(db.isProcessed("/p/a.jsonl", "h1")).toBe(false);
  });

  it("a project-pending row is NOT processed — deciding later re-distills it", () => {
    db.record({
      path: "/p/b.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "project-pending",
    });
    expect(db.isProcessed("/p/b.jsonl", "h1")).toBe(false);
  });

  it("a successful distill clears a stale project skip reason", () => {
    db.record({
      path: "/p/c.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "project-pending",
    });
    db.record({
      path: "/p/c.jsonl",
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/n.md"],
      content: "body",
      category: "pattern",
      topic: "t",
      project: "vir",
    });
    const row = db.getByPath("/p/c.jsonl");
    expect(row?.skip_reason).toBeNull();
    expect(db.isProcessed("/p/c.jsonl", "h1")).toBe(true);
  });

  it("a heuristic-filter skip (no reason) still counts as processed", () => {
    db.record({
      path: "/p/d.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
    });
    expect(db.isProcessed("/p/d.jsonl", "h1")).toBe(true);
  });

  it("countBySkipReason groups project-filtered rows", () => {
    db.record({ path: "/p/e1.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "project-pending" });
    db.record({ path: "/p/e2.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "project-pending" });
    db.record({ path: "/p/e3.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "project-excluded" });
    expect(db.countBySkipReason()).toEqual({
      "project-pending": 2,
      "project-excluded": 1,
    });
  });
});

describe("StateDb.listSessionMeta", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns per-session status rows for aggregation", () => {
    db.record({
      path: "/p/demo/a.jsonl",
      hash: "h1",
      skipped: false,
      notePaths: ["/v/n.md"],
      content: "body",
      category: "pattern",
      topic: "t",
      project: "demo",
    });
    db.record({
      path: "/p/demo/b.jsonl",
      hash: "h2",
      skipped: true,
      notePaths: [],
      skipReason: "project-pending",
    });
    const rows = db.listSessionMeta();
    expect(rows).toHaveLength(2);
    const a = rows.find((r) => r.path === "/p/demo/a.jsonl");
    const b = rows.find((r) => r.path === "/p/demo/b.jsonl");
    expect(a).toMatchObject({ hash: "h1", skipped: 0, skipReason: null, hasContent: 1 });
    expect(b).toMatchObject({ hash: "h2", skipped: 1, skipReason: "project-pending", hasContent: 0 });
  });
});

describe("StateDb transcript-category skip reasons are reversible", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("workflow-transcript and sidechain-transcript rows are NOT processed — flipping the knob re-enters them", () => {
    db.record({
      path: "/p/s/subagents/workflows/wf_1/a.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "workflow-transcript",
    });
    db.record({
      path: "/p/s/subagents/b.jsonl",
      hash: "h2",
      skipped: true,
      notePaths: [],
      skipReason: "sidechain-transcript",
    });
    expect(db.isProcessed("/p/s/subagents/workflows/wf_1/a.jsonl", "h1")).toBe(false);
    expect(db.isProcessed("/p/s/subagents/b.jsonl", "h2")).toBe(false);
    expect(db.countBySkipReason()).toEqual({
      "workflow-transcript": 1,
      "sidechain-transcript": 1,
    });
  });
});

describe("StateDb agent-transcript rows", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists the detected entrypoint and keeps the row re-enterable", () => {
    db.record({
      path: "/p/x/agent1.jsonl",
      hash: "h1",
      skipped: true,
      notePaths: [],
      skipReason: "agent-transcript",
      entrypoint: "sdk-py",
    });
    const row = db.getByPath("/p/x/agent1.jsonl");
    expect(row?.skip_reason).toBe("agent-transcript");
    expect(row?.entrypoint).toBe("sdk-py");
    expect(db.isProcessed("/p/x/agent1.jsonl", "h1")).toBe(false);
  });

  it("counts skipped agent transcripts grouped by entrypoint", () => {
    db.record({ path: "/p/a.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "agent-transcript", entrypoint: "sdk-py" });
    db.record({ path: "/p/b.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "agent-transcript", entrypoint: "sdk-py" });
    db.record({ path: "/p/c.jsonl", hash: "h", skipped: true, notePaths: [], skipReason: "agent-transcript", entrypoint: "sdk-ts" });
    expect(db.countAgentEntrypoints()).toEqual({ "sdk-py": 2, "sdk-ts": 1 });
  });

  it("a later record without entrypoint preserves the stored one", () => {
    db.record({ path: "/p/d.jsonl", hash: "h1", skipped: true, notePaths: [], skipReason: "agent-transcript", entrypoint: "sdk-py" });
    db.record({ path: "/p/d.jsonl", hash: "h2", skipped: true, notePaths: [], skipReason: "agent-transcript" });
    expect(db.getByPath("/p/d.jsonl")?.entrypoint).toBe("sdk-py");
  });
});

// updateContent is the dedupe merger's write path: the merged body replaces the
// stored content, so the old vector no longer describes the row. Leaving it in
// place is the 0.8.2-class blind spot on the UPDATE path — the NULL-only sweep
// can never heal a stale (non-NULL) embedding, so the reset must happen here.
describe("StateDb.updateContent embedding reset", () => {
  let dir: string;
  let db: StateDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
    db = new StateDb(join(dir, "vir.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("nulls the embedding so the sweep re-fills it", () => {
    const sessionId = "cccc3333-dddd-eeee";
    db.record({
      path: `/proj/${sessionId}.jsonl`,
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/vir/gotchas/x.md"],
      content: "original body",
      category: "gotcha",
      topic: "some topic",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-05-01T10:00:00.000Z",
    });
    db.storeEmbedding(sessionId, [0.1, 0.2, 0.3], { model: "nomic-embed-text", dim: 768 });
    expect(db.listEmbeddingTargets()).toHaveLength(0);

    db.updateContent(`/proj/${sessionId}.jsonl`, "merged body");

    const targets = db.listEmbeddingTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]?.content).toBe("merged body");
  });
});

describe("embedding model provenance", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("backfills nomic provenance for legacy embedded session rows on migration", () => {
    const p = join(dir, "vir.db");
    // A pre-provenance DB: sessions table without embedding_model/embedding_dim,
    // one row already embedded (only nomic ever wrote embeddings historically).
    const raw = new Database(p);
    raw.exec(
      `CREATE TABLE sessions (
         path TEXT PRIMARY KEY, hash TEXT NOT NULL, processed_at TEXT NOT NULL,
         skipped INTEGER NOT NULL DEFAULT 0, note_paths TEXT NOT NULL DEFAULT '[]',
         error TEXT, embedding TEXT)`,
    );
    raw
      .prepare(
        "INSERT INTO sessions (path, hash, processed_at, embedding) VALUES (?, ?, ?, ?)",
      )
      .run("/proj/a.jsonl", "h", "2026-01-01T00:00:00.000Z", "[0.1,0.2]");
    raw
      .prepare(
        "INSERT INTO sessions (path, hash, processed_at, embedding) VALUES (?, ?, ?, ?)",
      )
      .run("/proj/b.jsonl", "h2", "2026-01-01T00:00:00.000Z", null);
    raw.close();

    new StateDb(p).close();

    const check = new Database(p, { readonly: true });
    const embedded = check
      .prepare("SELECT embedding_model, embedding_dim FROM sessions WHERE path = '/proj/a.jsonl'")
      .get() as { embedding_model: string | null; embedding_dim: number | null };
    const bare = check
      .prepare("SELECT embedding_model, embedding_dim FROM sessions WHERE path = '/proj/b.jsonl'")
      .get() as { embedding_model: string | null; embedding_dim: number | null };
    check.close();
    expect(embedded).toEqual({ embedding_model: "nomic-embed-text", embedding_dim: 768 });
    expect(bare).toEqual({ embedding_model: null, embedding_dim: null });
  });

  it("backfills provenance on a legacy topics table too", () => {
    const p = join(dir, "vir.db");
    const raw = new Database(p);
    raw.exec(
      `CREATE TABLE topics (
         id TEXT PRIMARY KEY, topic_text TEXT NOT NULL, title TEXT NOT NULL,
         content TEXT NOT NULL, source_note_ids TEXT NOT NULL, confidence REAL,
         model TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
         embedding TEXT)`,
    );
    raw
      .prepare(
        `INSERT INTO topics (id, topic_text, title, content, source_note_ids, model, created_at, updated_at, embedding)
         VALUES ('t', 'auth', 'Auth', 'body', '[]', 'sonnet', '2026-01-01', '2026-01-01', '[0.5]')`,
      )
      .run();
    raw.close();

    new StateDb(p).close();

    const check = new Database(p, { readonly: true });
    const row = check
      .prepare("SELECT embedding_model, embedding_dim FROM topics WHERE id = 't'")
      .get() as { embedding_model: string | null; embedding_dim: number | null };
    check.close();
    expect(row).toEqual({ embedding_model: "nomic-embed-text", embedding_dim: 768 });
  });

  it("storeEmbedding records the model and dimension that produced the vector", () => {
    const db = new StateDb(join(dir, "vir.db"));
    const sessionId = "dddd4444-eeee-ffff";
    db.record({
      path: `/proj/${sessionId}.jsonl`,
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/vir/patterns/x.md"],
      content: "note body",
      category: "pattern",
      topic: "provenance topic",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-05-01T10:00:00.000Z",
    });

    db.storeEmbedding(sessionId, [0.1, 0.2], {
      model: "bge-small-en-v1.5",
      dim: 384,
    });

    const rows = db.getEmbeddings("/vault/vir");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.embeddingModel).toBe("bge-small-en-v1.5");
    expect(rows[0]?.embeddingDim).toBe(384);
    db.close();
  });

  it("updateContent nulls provenance together with the embedding", () => {
    const db = new StateDb(join(dir, "vir.db"));
    const sessionId = "eeee5555-ffff-0000";
    db.record({
      path: `/proj/${sessionId}.jsonl`,
      hash: "h1",
      skipped: false,
      notePaths: ["/vault/vir/gotchas/x.md"],
      content: "original",
      category: "gotcha",
      topic: "t",
      project: "demo",
      confidence: 0.9,
      startedAt: "2026-05-01T10:00:00.000Z",
    });
    db.storeEmbedding(sessionId, [0.1], { model: "nomic-embed-text", dim: 768 });

    db.updateContent(`/proj/${sessionId}.jsonl`, "merged");

    const check = new Database(join(dir, "vir.db"), { readonly: true });
    const row = check
      .prepare("SELECT embedding, embedding_model, embedding_dim FROM sessions")
      .get() as { embedding: null; embedding_model: null; embedding_dim: null };
    check.close();
    expect(row).toEqual({ embedding: null, embedding_model: null, embedding_dim: null });
    db.close();
  });
});

// The read-only MCP path deliberately skips migrations (they are writes), so a
// DB that upgraded but never had a writable pass still carries the ORIGINAL
// sessions schema. getStats names six migration-added columns; on such a DB
// SQLite raises "no such column" and the whole vir_status tool dies.
describe("StateDb.getStats on a pre-migration schema", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-db-old-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty stats instead of throwing", () => {
    const path = join(dir, "vir.db");
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE sessions (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0,
        note_paths TEXT NOT NULL DEFAULT '[]',
        error TEXT
      );
    `);
    raw.close();

    const db = new StateDb(path, { readonly: true });
    try {
      const stats = db.getStats();
      expect(stats.total).toBe(0);
      expect(stats.oldestNote).toBe("");
    } finally {
      db.close();
    }
  });
});

describe("countKeepVerdicts", () => {
  it("counts notes and not-kept sessions since a date, nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "vir-keep-"));
    const db = new StateDb(join(dir, "vir.db"));
    const row = { hash: "h", notePaths: [] };
    db.record({ ...row, path: "/a", skipped: false, content: "note", category: "pattern", topic: "t" });
    db.record({ ...row, path: "/b", skipped: true, skipReason: "not-kept", skipDetail: "dull" });
    db.record({ ...row, path: "/c", skipped: true });
    db.record({ ...row, path: "/d", skipped: true, skipReason: "agent-transcript" });
    expect(db.countKeepVerdicts("2000-01-01")).toEqual({ kept: 1, notKept: 1 });
    expect(db.countKeepVerdicts("2999-01-01")).toEqual({ kept: 0, notKept: 0 });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
