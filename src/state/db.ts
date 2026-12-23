import type { JournalEvent } from "../journal/events.js";
import type { DecisionNote, JournalSession } from "../journal/render.js";
import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { LEGACY_STATE_PATH, STATE_PATH } from "../config.js";
import type { Category } from "../pipeline/types.js";
import { makeSlug } from "../pipeline/slug.js";
import { contentHash, type AuditVerdict } from "../audit/types.js";
import type { InsightRow } from "../connect/types.js";

export interface SessionRow {
  path: string;
  hash: string;
  processed_at: string;
  skipped: number;
  note_paths: string;
  error: string | null;
  content: string | null;
  category: string | null;
  topic: string | null;
  project: string | null;
  confidence: number | null;
  started_at: string | null;
  attempts: number;
  skip_reason: string | null;
  skip_detail?: string | null;
  entrypoint: string | null;
  // Added by later migrations: absent on a pre-migration DB read without
  // migrating (the read-only MCP path), so optional here.
  archived?: number;
  embedding?: string | null;
  embedding_model?: string | null;
  embedding_dim?: number | null;
  pruned_at?: string | null;
  prune_reason?: string | null;
  rejected_at?: string | null;
  audit_verdict?: string | null;
  audit_reason?: string | null;
  audit_merge_into?: string | null;
  audit_content_hash?: string | null;
  audited_at?: string | null;
}

// Why a session was skipped without ever reaching a paid call. Heuristic-
// filter skips keep a NULL reason, and "not-kept" is the classifier's verdict
// after a paid call (its reason is in skip_detail). Both are final for that
// hash, so they stay "processed" — unlike the gated reasons,
// which must re-enter the pipeline when the config decision changes:
// project-* when the project decision flips, *-transcript when the
// workflowTranscripts knob flips to "include".
export type SkipReason =
  | "project-excluded"
  | "project-pending"
  | "workflow-transcript"
  | "sidechain-transcript"
  | "agent-transcript"
  | "not-kept";

const GATED_SKIP_REASONS: ReadonlySet<string> = new Set([
  "project-excluded",
  "project-pending",
  "workflow-transcript",
  "sidechain-transcript",
  "agent-transcript",
]);

// Which embedder produced a stored vector. Vectors from different models live
// in incompatible geometries — cosine across them is confident nonsense — so
// every embedding row carries its provenance and retrieval partitions on it.
export interface EmbeddingProvenance {
  model: string;
  dim: number;
}

// Every embedding written before provenance existed came from Ollama's
// nomic-embed-text (the only embedder any vir binary ever had), so legacy rows
// backfill to this on migration.
export const LEGACY_EMBEDDING_PROVENANCE: EmbeddingProvenance = {
  model: "nomic-embed-text",
  dim: 768,
};

export interface EmbeddingRow {
  sessionId: string;
  topic: string;
  category: string;
  project: string;
  filePath: string;
  embedding: number[];
  embeddingModel: string;
  embeddingDim: number;
}

// A distilled session that still has no embedding — the backfill set for the
// self-heal sweep (and the "pending embedding" count). Carries just the columns
// the pure selector `selectEmbeddingTargets` needs to mirror the SQL filter.
export interface EmbeddingTargetRow {
  path: string;
  content: string | null;
  skipped: number;
  error: string | null;
  embedding: string | null;
  topic: string | null;
  category: string | null;
  archived: number | null;
}

// A synthesized topic page (`vir compose`) that still has no embedding — the
// topics-table counterpart of EmbeddingTargetRow. Topics carry no
// skipped/error/category gates; a topic just needs content + a NULL embedding to
// be a backfill target. Pure-function counterpart `selectTopicEmbeddingTargets`.
export interface TopicEmbeddingTargetRow {
  id: string;
  content: string | null;
  embedding: string | null;
}

// A distilled article that still has no embedding — the articles-table
// counterpart of EmbeddingTargetRow, the exact complement of
// getArticleEmbeddings(): same gates (skipped=0, error null, note_path set),
// but `embedding IS NULL`. Articles have no `archived` column, so unlike the
// session row there's no archived gate. `path` (the source PK) keys the
// storeArticleEmbedding back-fill; `notePath` mirrors getArticleEmbeddings'
// note_path IS NOT NULL so "pending" means "will become retrievable once
// embedded". Pure-function counterpart `selectArticleEmbeddingTargets`.
export interface ArticleEmbeddingTargetRow {
  path: string;
  notePath: string | null;
  content: string | null;
  skipped: number;
  error: string | null;
  embedding: string | null;
}

// A distilled PDF still without an embedding — the pdfs-table counterpart of
// ArticleEmbeddingTargetRow, the exact complement of getPdfEmbeddings(). Same
// gates (skipped=0, error null, note_path set, content present, embedding NULL);
// `path` (the source PK) keys the storePdfEmbedding back-fill. Pure-function
// counterpart `selectPdfEmbeddingTargets`.
export interface PdfEmbeddingTargetRow {
  path: string;
  notePath: string | null;
  content: string | null;
  skipped: number;
  error: string | null;
  embedding: string | null;
}

export interface ProjectStats {
  total: number;
  patterns: number;
  gotchas: number;
  decisions: number;
  tools: number;
  avgConfidence: number;
  lastSeen: string;
}

export interface KnowledgeStats {
  total: number;
  byProject: Record<string, ProjectStats>;
  byCategory: Record<string, number>;
  avgConfidence: number;
  highConf: number;
  lowConf: number;
  oldestNote: string;
  newestNote: string;
}

export interface DistilledRow {
  path: string;
  sessionId: string;
  startedAt: string | null;
  category: Category;
  topic: string;
  project: string;
  confidence: number;
  content: string;
  // Distill-time one-line rule (gotchas only); null on older notes.
  lesson: string | null;
}

export interface AuditRecordInput {
  verdict: AuditVerdict;
  reason: string;
  // Session id of the note this one duplicates; only for verdict "merge".
  mergeInto: string | null;
  contentHash: string;
}

export interface AuditRow {
  path: string;
  sessionId: string;
  verdict: AuditVerdict;
  reason: string;
  mergeInto: string | null;
  auditedAt: string;
  fresh: boolean;
}

export type GroundVerdict = "supported" | "unbacked" | "contradicted";

export interface GroundRecordInput {
  verdict: GroundVerdict;
  reason: string;
  contentHash: string;
}

export interface GroundRow {
  path: string;
  verdict: GroundVerdict;
  reason: string;
  groundedAt: string;
  fresh: boolean;
}

export interface ArticleRow {
  path: string;
  notePath: string | null;
  title: string;
  url: string | null;
  author: string | null;
  published: string | null;
  category: string;
  confidence: number;
  distilledAt: string | null;
  content: string;
}

export interface MeetingRow {
  id: string;
  source: string;
  sourcePath: string;
  kind: string | null;
  title: string;
  date: string | null;
  project: string | null;
  notePath: string;
  content: string;
  ingestedAt: string;
  updatedAt: string;
  hasEmbedding: boolean;
}

export interface MeetingEmbeddingTargetRow {
  id: string;
  notePath: string;
  content: string;
}

export interface PdfRow {
  path: string;
  notePath: string | null;
  title: string;
  category: string;
  pages: number | null;
  confidence: number;
  distilledAt: string | null;
  content: string;
}

export interface TopicRow {
  id: string;
  topicText: string;
  title: string;
  content: string;
  sourceNoteIds: string[];
  confidence: number | null;
  model: string;
  createdAt: string;
  updatedAt: string;
}

interface ColumnInfo {
  name: string;
}

const ADDED_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "content", ddl: "ALTER TABLE sessions ADD COLUMN content TEXT" },
  { name: "category", ddl: "ALTER TABLE sessions ADD COLUMN category TEXT" },
  { name: "topic", ddl: "ALTER TABLE sessions ADD COLUMN topic TEXT" },
  { name: "project", ddl: "ALTER TABLE sessions ADD COLUMN project TEXT" },
  {
    name: "confidence",
    ddl: "ALTER TABLE sessions ADD COLUMN confidence REAL",
  },
  {
    name: "started_at",
    ddl: "ALTER TABLE sessions ADD COLUMN started_at TEXT",
  },
  {
    name: "archived",
    ddl: "ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
  },
  { name: "embedding", ddl: "ALTER TABLE sessions ADD COLUMN embedding TEXT" },
  {
    name: "attempts",
    // Consecutive failed distill attempts. Existing rows default to 0 —
    // historical failures don't count toward the bound; the counter starts
    // with the first failure recorded after this migration.
    ddl: "ALTER TABLE sessions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
  },
  {
    name: "skip_reason",
    ddl: "ALTER TABLE sessions ADD COLUMN skip_reason TEXT",
  },
  {
    // Why the classifier said a "not-kept" session holds nothing worth a note.
    name: "skip_detail",
    ddl: "ALTER TABLE sessions ADD COLUMN skip_detail TEXT",
  },
  {
    // Prune state. Deliberately NOT a skip_reason: `skipped` means "never
    // distilled", and 0.14.0 learned the hard way that overloading it on a row
    // that holds a note is a semi-prune wearing a filter's clothes. A pruned
    // row keeps its content and embedding so a restore is exact.
    name: "pruned_at",
    ddl: "ALTER TABLE sessions ADD COLUMN pruned_at TEXT",
  },
  {
    name: "prune_reason",
    ddl: "ALTER TABLE sessions ADD COLUMN prune_reason TEXT",
  },
  {
    // Launch signature of the transcript's first user line (e.g. "sdk-py").
    // Recorded whenever the pipeline knows it; NULL for pre-existing rows.
    name: "entrypoint",
    ddl: "ALTER TABLE sessions ADD COLUMN entrypoint TEXT",
  },
  {
    // `vir review` rejection. The review verdict used to live only in the
    // note file's location, which SQL cannot see, so a rejected note kept
    // serving every DB-backed read path. Same shape as pruned_at: the row
    // keeps its content and stays processed, so a restore is exact.
    name: "rejected_at",
    ddl: "ALTER TABLE sessions ADD COLUMN rejected_at TEXT",
  },
  {
    // `vir audit` suggestion. Never a gate: servingGate() does not read it.
    name: "audit_verdict",
    ddl: "ALTER TABLE sessions ADD COLUMN audit_verdict TEXT",
  },
  { name: "audit_reason", ddl: "ALTER TABLE sessions ADD COLUMN audit_reason TEXT" },
  {
    name: "audit_merge_into",
    ddl: "ALTER TABLE sessions ADD COLUMN audit_merge_into TEXT",
  },
  {
    // SHA-256 of `content` at judgment time; a mismatch makes the verdict stale.
    name: "audit_content_hash",
    ddl: "ALTER TABLE sessions ADD COLUMN audit_content_hash TEXT",
  },
  { name: "audited_at", ddl: "ALTER TABLE sessions ADD COLUMN audited_at TEXT" },
  {
    // `vir audit --transcript`: was every claim in the note found in its own
    // transcript? "supported" | "unbacked" | "contradicted". Never a gate.
    name: "ground_verdict",
    ddl: "ALTER TABLE sessions ADD COLUMN ground_verdict TEXT",
  },
  { name: "ground_reason", ddl: "ALTER TABLE sessions ADD COLUMN ground_reason TEXT" },
  {
    // SHA-256 of `content` at check time; a mismatch makes the result stale.
    name: "ground_content_hash",
    ddl: "ALTER TABLE sessions ADD COLUMN ground_content_hash TEXT",
  },
  { name: "grounded_at", ddl: "ALTER TABLE sessions ADD COLUMN grounded_at TEXT" },
  {
    // The gotcha's one-line rule for `vir sync-claude`, written at distill
    // time. NULL for notes distilled before it; those fall back to
    // extractLesson. Never backfilled: that would be a paid re-distill.
    name: "lesson",
    ddl: "ALTER TABLE sessions ADD COLUMN lesson TEXT",
  },
];

// After this many consecutive failed distills, `vir run` stops retrying the
// session — only `vir reconcile --force` may retry it. Bounds unattended
// daemon spend on a transcript that fails persistently (each retry is a paid
// classify call at minimum).
export const MAX_DISTILL_ATTEMPTS = 3;

// One distilled row as the prune planner sees it.
export interface PruneCandidateRow {
  path: string;
  entrypoint: string | null;
  category: Category;
  topic: string;
  project: string | null;
  pruned_at: string | null;
  prune_reason: string | null;
  rejected_at: string | null;
  archived: number;
}

export class StateDb {
  private db: Database.Database;

  constructor(path: string = STATE_PATH, opts: { readonly?: boolean } = {}) {
    if (opts.readonly) {
      // Read-only consumers (the `vir mcp` server) must never mutate state.
      // Open read-only and skip the WAL pragma + migrations — both are writes.
      // The DB must already exist; a fresh install has nothing to serve yet.
      this.db = new Database(path, { readonly: true, fileMustExist: true });
      return;
    }
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // One-shot rename: docs always referred to vir.db, but earlier builds
    // wrote to state.db. Migrate transparently so deleting `vir.db` does
    // what the user expects.
    if (
      path === STATE_PATH &&
      !existsSync(STATE_PATH) &&
      existsSync(LEGACY_STATE_PATH)
    ) {
      try {
        renameSync(LEGACY_STATE_PATH, STATE_PATH);
      } catch {
        // If rename fails (cross-device, perms), fall through — better-sqlite3
        // will simply open a fresh DB at STATE_PATH.
      }
    }
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0,
        note_paths TEXT NOT NULL DEFAULT '[]',
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(hash);
      CREATE TABLE IF NOT EXISTS articles (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0,
        note_path TEXT,
        error TEXT,
        content TEXT,
        category TEXT,
        title TEXT,
        url TEXT,
        author TEXT,
        published TEXT,
        confidence REAL,
        distilled_at TEXT,
        embedding TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_articles_hash ON articles(hash);
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        topic_text TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_note_ids TEXT NOT NULL,
        confidence REAL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding TEXT
      );
      CREATE TABLE IF NOT EXISTS pdfs (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0,
        note_path TEXT,
        error TEXT,
        content TEXT,
        category TEXT,
        title TEXT,
        pages INTEGER,
        confidence REAL,
        distilled_at TEXT,
        embedding TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pdfs_hash ON pdfs(hash);
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_path TEXT NOT NULL,
        kind TEXT,
        title TEXT NOT NULL,
        date TEXT,
        project TEXT,
        note_path TEXT NOT NULL,
        content TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding TEXT,
        embedding_model TEXT,
        embedding_dim INTEGER
      );
      CREATE TABLE IF NOT EXISTS insights (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        insight_type TEXT NOT NULL,
        status TEXT NOT NULL,
        promotion TEXT NOT NULL,
        scope TEXT NOT NULL,
        rule TEXT NOT NULL,
        why TEXT NOT NULL,
        member_session_ids TEXT NOT NULL,
        member_hashes TEXT NOT NULL,
        sources TEXT NOT NULL,
        evidence TEXT NOT NULL,
        sessions INTEGER NOT NULL,
        projects TEXT NOT NULL,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        evidence_changed INTEGER NOT NULL DEFAULT 0,
        pending TEXT,
        model TEXT NOT NULL,
        embedding TEXT,
        embedding_model TEXT,
        embedding_dim INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS journal_sessions (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );
      CREATE TABLE IF NOT EXISTS journal_events (
        path TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (path, seq)
      );
      CREATE TABLE IF NOT EXISTS lesson_embeddings (
        content_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        vector TEXT NOT NULL,
        PRIMARY KEY (content_hash, model)
      );
    `);
    this.migrate();
  }

  private migrate(): void {
    const rows = this.db
      .prepare("PRAGMA table_info(sessions)")
      .all() as ColumnInfo[];
    const existing = new Set(rows.map((r) => r.name));
    for (const col of ADDED_COLUMNS) {
      if (!existing.has(col.name)) this.db.exec(col.ddl);
    }
    // Repair (0.23.3): a filter or low-confidence skip on a re-processed
    // session used to overwrite its distilled row with skipped=1, hiding a note
    // whose content was kept. Only that bug leaves skipped=1 with content, no
    // skip_reason and no error: gated skips carry a reason, never-distilled
    // skips have no content, and prune/reject/archive use their own columns.
    // Idempotent; note_paths is never read, so it needs no restore.
    this.db.exec(
      `UPDATE sessions SET skipped = 0
       WHERE skipped = 1 AND skip_reason IS NULL AND error IS NULL
         AND content IS NOT NULL AND content <> ''`,
    );
    // Consecutive failed distills for the doc tables, same bound as sessions.
    // Existing rows default to 0, so an errored row left by an earlier version
    // gets the full MAX_DISTILL_ATTEMPTS retries.
    for (const table of ["articles", "pdfs"]) {
      const cols = new Set(
        (
          this.db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]
        ).map((r) => r.name),
      );
      if (!cols.has("attempts")) {
        this.db.exec(
          `ALTER TABLE ${table} ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
        );
      }
    }
    // Embedding provenance, all four embedding-bearing tables. Backfill is safe
    // and idempotent: rows embedded before provenance existed can only have come
    // from nomic (the sole embedder in every prior release), and the WHERE
    // clause never touches rows that already carry provenance.
    for (const table of ["sessions", "articles", "pdfs", "topics"]) {
      const cols = new Set(
        (
          this.db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]
        ).map((r) => r.name),
      );
      if (!cols.has("embedding_model")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN embedding_model TEXT`);
      }
      if (!cols.has("embedding_dim")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN embedding_dim INTEGER`);
      }
      this.db.exec(
        `UPDATE ${table}
         SET embedding_model = '${LEGACY_EMBEDDING_PROVENANCE.model}',
             embedding_dim = ${LEGACY_EMBEDDING_PROVENANCE.dim}
         WHERE embedding IS NOT NULL AND embedding_model IS NULL`,
      );
    }
  }

  // True when `table` carries the provenance columns. The read-only MCP path
  // skips migrations, so an upgraded-but-never-written DB may lack them; read
  // paths must degrade to legacy provenance instead of erroring.
  private columnCache = new Map<string, Set<string>>();
  private columnsOf(table: string): Set<string> {
    const cached = this.columnCache.get(table);
    if (cached !== undefined) return cached;
    let cols: Set<string>;
    try {
      cols = new Set(
        (
          this.db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]
        ).map((r) => r.name),
      );
    } catch {
      cols = new Set();
    }
    this.columnCache.set(table, cols);
    return cols;
  }

  private hasProvenance(table: string): boolean {
    return this.columnsOf(table).has("embedding_model");
  }

  // `AND pruned_at IS NULL AND rejected_at IS NULL`, each clause only when its
  // column exists. The read-only MCP path skips migrations, so an
  // upgraded-but-never-written DB may lack either column — naming one
  // unconditionally would take out every read path at once, which is exactly
  // the class of break #19 was.
  private servingGate(): string {
    const cols = this.columnsOf("sessions");
    return (
      (cols.has("pruned_at") ? " AND pruned_at IS NULL" : "") +
      (cols.has("rejected_at") ? " AND rejected_at IS NULL" : "")
    );
  }

  // Rows for one session, matched on the full id in the transcript filename.
  // Notes carry the full id in frontmatter; the 8-char filename suffix is only
  // a hint and must never select a row. Ids are UUIDs or `agent-<hex>` (older
  // subagent transcripts); anything outside that alphabet could smuggle a LIKE
  // wildcard (`%`, `_`) in from a hand-edited frontmatter, so it selects nothing.
  private sessionPathPattern(sessionId: string): string | null {
    return /^[A-Za-z0-9-]+$/.test(sessionId) ? `%/${sessionId}.jsonl` : null;
  }

  // Stop a review-rejected session serving any read path. Keeps an earlier
  // rejection time. Returns the number of rows marked.
  markRejected(sessionId: string, now: string = new Date().toISOString()): number {
    const pattern = this.sessionPathPattern(sessionId);
    if (pattern === null) return 0;
    return this.db
      .prepare(
        "UPDATE sessions SET rejected_at = ? WHERE rejected_at IS NULL AND path LIKE ?",
      )
      .run(now, pattern).changes;
  }

  clearRejected(sessionId: string): number {
    const pattern = this.sessionPathPattern(sessionId);
    if (pattern === null) return 0;
    return this.db
      .prepare(
        "UPDATE sessions SET rejected_at = NULL WHERE rejected_at IS NOT NULL AND path LIKE ?",
      )
      .run(pattern).changes;
  }

  recordAudit(
    path: string,
    a: AuditRecordInput,
    now: string = new Date().toISOString(),
  ): number {
    return this.db
      .prepare(
        `UPDATE sessions SET audit_verdict = ?, audit_reason = ?, audit_merge_into = ?,
           audit_content_hash = ?, audited_at = ?
         WHERE path = ?`,
      )
      .run(a.verdict, a.reason, a.mergeInto, a.contentHash, now, path).changes;
  }

  recordGround(
    path: string,
    g: GroundRecordInput,
    now: string = new Date().toISOString(),
  ): number {
    return this.db
      .prepare(
        `UPDATE sessions SET ground_verdict = ?, ground_reason = ?,
           ground_content_hash = ?, grounded_at = ?
         WHERE path = ?`,
      )
      .run(g.verdict, g.reason, g.contentHash, now, path).changes;
  }

  // Transcript-check results for rows that still serve notes (same gates as
  // listAudits).
  listGrounds(): GroundRow[] {
    if (!this.columnsOf("sessions").has("ground_verdict")) return [];
    const rows = this.db
      .prepare(
        `SELECT path, content, ground_verdict, ground_reason, ground_content_hash, grounded_at
         FROM sessions
         WHERE ground_verdict IS NOT NULL
           AND skipped = 0
           AND COALESCE(archived, 0) = 0${this.servingGate()}`,
      )
      .all() as Array<{
      path: string;
      content: string | null;
      ground_verdict: GroundVerdict;
      ground_reason: string | null;
      ground_content_hash: string | null;
      grounded_at: string;
    }>;
    return rows.map((r) => ({
      path: r.path,
      verdict: r.ground_verdict,
      reason: r.ground_reason ?? "",
      groundedAt: r.grounded_at,
      fresh: r.ground_content_hash === contentHash(r.content ?? ""),
    }));
  }

  // Verdicts for rows that still serve notes. Rejected, pruned and archived rows
  // are left out: their verdict has already been acted on.
  listAudits(): AuditRow[] {
    if (!this.columnsOf("sessions").has("audit_verdict")) return [];
    const rows = this.db
      .prepare(
        `SELECT path, content, audit_verdict, audit_reason, audit_merge_into,
                audit_content_hash, audited_at
         FROM sessions
         WHERE audit_verdict IS NOT NULL
           AND skipped = 0
           AND COALESCE(archived, 0) = 0${this.servingGate()}`,
      )
      .all() as Array<{
      path: string;
      content: string | null;
      audit_verdict: AuditVerdict;
      audit_reason: string | null;
      audit_merge_into: string | null;
      audit_content_hash: string | null;
      audited_at: string;
    }>;
    return rows.map((r) => ({
      path: r.path,
      sessionId: deriveSessionId(r.path),
      verdict: r.audit_verdict,
      reason: r.audit_reason ?? "",
      mergeInto: r.audit_merge_into,
      auditedAt: r.audited_at,
      fresh: r.audit_content_hash === contentHash(r.content ?? ""),
    }));
  }

  // Demote a distilled row: it stops serving every read path but keeps its
  // content, embedding, hash and `skipped` value, so `vir prune --restore`
  // puts it back exactly as it was.
  markPruned(
    path: string,
    reason: string,
    now: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        "UPDATE sessions SET pruned_at = ?, prune_reason = ? WHERE path = ?",
      )
      .run(now, reason, path);
  }

  isPruned(path: string): boolean {
    if (!this.columnsOf("sessions").has("pruned_at")) return false;
    const row = this.db
      .prepare("SELECT pruned_at FROM sessions WHERE path = ?")
      .get(path) as { pruned_at: string | null } | undefined;
    return row?.pruned_at != null;
  }

  clearPruned(path: string): void {
    this.db
      .prepare(
        "UPDATE sessions SET pruned_at = NULL, prune_reason = NULL WHERE path = ?",
      )
      .run(path);
  }

  countPrunedByReason(): Record<string, number> {
    if (!this.columnsOf("sessions").has("pruned_at")) return {};
    const rows = this.db
      .prepare(
        `SELECT COALESCE(prune_reason, 'unknown') AS reason, COUNT(*) AS n
         FROM sessions WHERE pruned_at IS NOT NULL GROUP BY reason`,
      )
      .all() as Array<{ reason: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.reason] = r.n;
    return out;
  }

  // Every distilled row with the fields the prune classifier needs. Already
  // pruned rows are included so a plan can report them instead of counting
  // them again as fresh candidates.
  // Every row that could have produced a note file, pruned or not, WITHOUT
  // filtering on content. A session awaiting reconcile has an empty content
  // column but its note file on disk is real — a caller deciding whether a file
  // is debris must see that row, or it will call a live note an orphan.
  // Sessions that errored and never produced a note. Used by the doctor
  // failure check, which decides recoverability by looking at whether each
  // transcript still exists on disk — a filesystem question, so the rows come
  // back raw rather than being counted here.
  listDistillFailures(): Array<{ path: string; processed_at: string }> {
    const gate = this.servingGate();
    return this.db
      .prepare(
        `SELECT path, processed_at
         FROM sessions
         WHERE skipped = 0
           AND error IS NOT NULL AND error != ''
           AND (content IS NULL OR content = '')${gate}`,
      )
      .all() as Array<{ path: string; processed_at: string }>;
  }

  journalSessionHash(path: string): string | null {
    const row = this.db
      .prepare("SELECT hash FROM journal_sessions WHERE path = ?")
      .get(path) as { hash: string } | undefined;
    return row?.hash ?? null;
  }

  // A transcript only grows or changes as a whole, so its events are replaced
  // together: a crash mid-write must not leave half a session behind.
  replaceJournalSession(s: Omit<JournalSession, "events"> & { hash: string; events: JournalEvent[] }): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM journal_events WHERE path = ?").run(s.path);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO journal_sessions (path, hash, project, session_id, started_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(s.path, s.hash, s.project, s.sessionId, s.startedAt, s.endedAt);
      const insert = this.db.prepare(
        "INSERT INTO journal_events (path, seq, kind, at, data) VALUES (?, ?, ?, ?, ?)",
      );
      s.events.forEach((e, seq) => insert.run(s.path, seq, e.kind, e.at, JSON.stringify(e)));
    })();
  }

  listJournalSessions(): JournalSession[] {
    const sessions = this.db
      .prepare(
        `SELECT path, project, session_id AS sessionId, started_at AS startedAt, ended_at AS endedAt
         FROM journal_sessions ORDER BY COALESCE(started_at, ''), path`,
      )
      .all() as Array<Omit<JournalSession, "events">>;
    const events = new Map<string, JournalEvent[]>();
    const rows = this.db
      .prepare("SELECT path, data FROM journal_events ORDER BY path, seq")
      .all() as Array<{ path: string; data: string }>;
    for (const r of rows) {
      const list = events.get(r.path) ?? [];
      list.push(JSON.parse(r.data) as JournalEvent);
      events.set(r.path, list);
    }
    return sessions.map((s) => ({ ...s, events: events.get(s.path) ?? [] }));
  }

  // Live decision notes only: a pruned, review-rejected or archived note has
  // no file to link to. servingGate() is the same gate every read path uses.
  listJournalDecisions(): DecisionNote[] {
    return this.db
      .prepare(
        `SELECT path, topic FROM sessions
         WHERE skipped = 0
           AND topic IS NOT NULL
           AND category = 'decision'
           AND COALESCE(archived, 0) = 0${this.servingGate()}
         ORDER BY path`,
      )
      .all() as DecisionNote[];
  }

  listAllNoteRows(): Array<{
    path: string;
    topic: string;
    category: Category;
    pruned_at: string | null;
  }> {
    const prunedCol = this.columnsOf("sessions").has("pruned_at");
    return this.db
      .prepare(
        `SELECT path, topic, category${prunedCol ? ", pruned_at" : ", NULL AS pruned_at"}
         FROM sessions
         WHERE skipped = 0
           AND topic IS NOT NULL
           AND category IS NOT NULL
           AND COALESCE(archived, 0) = 0`,
      )
      .all() as Array<{
      path: string;
      topic: string;
      category: Category;
      pruned_at: string | null;
    }>;
  }

  listPruneCandidates(): PruneCandidateRow[] {
    const cols = this.columnsOf("sessions");
    if (!cols.has("pruned_at")) return [];
    return this.db
      .prepare(
        `SELECT path, entrypoint, category, topic, project,
                pruned_at, prune_reason, COALESCE(archived,0) AS archived,
                ${cols.has("rejected_at") ? "rejected_at" : "NULL AS rejected_at"}
         FROM sessions
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND content != ''
           AND category IS NOT NULL
           AND topic IS NOT NULL`,
      )
      .all() as PruneCandidateRow[];
  }

  // Live distilled rows whose transcript file name is a real session id (see
  // sessionKeyOf) — the input to `vir prune --duplicates`. "Live" is the
  // serving state: distilled, not archived, pruned or review-rejected.
  listSessionCopies(): Array<{
    path: string;
    sessionId: string;
    processedAt: string;
    contentLength: number;
    category: Category;
    topic: string;
    project: string | null;
    hasAuditVerdict: boolean;
    hasGroundVerdict: boolean;
    hasLesson: boolean;
  }> {
    const cols = this.columnsOf("sessions");
    const pick = (c: string, as: string): string => (cols.has(c) ? `${c} AS ${as}` : `NULL AS ${as}`);
    const rows = this.db
      .prepare(
        `SELECT path, processed_at, length(content) AS len, category, topic, project,
                ${pick("audit_verdict", "av")}, ${pick("ground_verdict", "gv")}, ${pick("lesson", "les")}
         FROM sessions
         WHERE ${LIVE_ROW}${this.servingGate()}`,
      )
      .all() as Array<{
      path: string;
      processed_at: string;
      len: number;
      category: Category;
      topic: string;
      project: string | null;
      av: string | null;
      gv: string | null;
      les: string | null;
    }>;
    const out = [];
    for (const r of rows) {
      const sessionId = sessionKeyOf(r.path);
      if (sessionId === null) continue;
      out.push({
        path: r.path,
        sessionId,
        processedAt: r.processed_at,
        contentLength: r.len,
        category: r.category,
        topic: r.topic,
        project: r.project,
        hasAuditVerdict: r.av !== null,
        hasGroundVerdict: r.gv !== null,
        hasLesson: r.les !== null && r.les !== "",
      });
    }
    return out;
  }

  // The live row of the same session stored under a different transcript path,
  // or null. The distill-time guard: a session copied into a second project
  // folder must not be distilled again. Null when `path` serves its own note
  // (re-distilling it replaces that note, it adds no copy) or when the file
  // name is not a session id.
  liveCopyOf(path: string): string | null {
    const sessionId = sessionKeyOf(path);
    if (sessionId === null) return null;
    const rows = this.db
      .prepare(
        `SELECT path FROM sessions
         WHERE path LIKE ? AND ${LIVE_ROW}${this.servingGate()}`,
      )
      .all(`%/${sessionId}.jsonl`) as Array<{ path: string }>;
    // LIKE also matches a longer basename ending in the id; keep exact ones.
    const live = rows.filter((r) => sessionKeyOf(r.path) === sessionId);
    if (live.some((r) => r.path === path)) return null;
    return live[0]?.path ?? null;
  }

  getByPath(path: string): SessionRow | undefined {
    return this.db
      .prepare("SELECT * FROM sessions WHERE path = ?")
      .get(path) as SessionRow | undefined;
  }

  // A gated skip row (project filter or transcript-category filter) never
  // counts as processed: its transcript was recorded but never distilled, so
  // the moment the gating decision changes it must re-enter the pipeline —
  // a matching hash must not hide it.
  isProcessed(path: string, hash: string): boolean {
    const row = this.getByPath(path);
    return (
      row !== undefined &&
      row.hash === hash &&
      !(row.skip_reason !== null && GATED_SKIP_REASONS.has(row.skip_reason))
    );
  }

  // Minimal per-session status projection for `vir projects` aggregation —
  // one query instead of a getByPath per discovered file.
  listSessionMeta(): Array<{
    path: string;
    hash: string;
    skipped: number;
    skipReason: string | null;
    hasContent: number;
  }> {
    return this.db
      .prepare(
        `SELECT path, hash, skipped, skip_reason AS skipReason,
                (content IS NOT NULL AND content != '') AS hasContent
         FROM sessions`,
      )
      .all() as Array<{
      path: string;
      hash: string;
      skipped: number;
      skipReason: string | null;
      hasContent: number;
    }>;
  }

  countBySkipReason(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT skip_reason AS reason, COUNT(*) AS c
         FROM sessions
         WHERE skip_reason IS NOT NULL
         GROUP BY skip_reason`,
      )
      .all() as Array<{ reason: string; c: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.reason] = r.c;
    return out;
  }

  // Keep-or-drop verdicts since a date (ISO), for doctor's keep-rate line.
  countKeepVerdicts(since: string): { kept: number; notKept: number } {
    return this.db
      .prepare(
        `SELECT COUNT(CASE WHEN skipped = 0 AND error IS NULL AND content <> '' THEN 1 END) AS kept,
                COUNT(CASE WHEN skip_reason = 'not-kept' THEN 1 END) AS notKept
         FROM sessions WHERE processed_at >= ?`,
      )
      .get(since) as { kept: number; notKept: number };
  }

  // Rows the reconcile flow looks for: sessions that the pipeline thought it
  // had distilled (`skipped = 0`) but that ended up with no content — the
  // pre-0.7.2 silent shape (`content = ''`) and the errored shape
  // (`content IS NULL`) — plus, since 0.12.1, error rows that still HOLD
  // content: a failed re-distill whose COALESCE preserved the previous good
  // note. Those were invisible to both run and the old selector. Pure SQL
  // filter for performance + a pure-function counterpart
  // (`selectReconcileTargets`) for unit tests against fixture rows — keep
  // the two predicates identical.
  listReconcileTargets(): SessionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE skipped = 0
           AND (content IS NULL OR content = ''
                OR (error IS NOT NULL AND error != ''))${this.servingGate()}`,
      )
      .all() as SessionRow[];
  }

  // Sessions skipped with no reason: free-filter skips, and classifier drops
  // from before 0.44.2, which recorded none.
  listSkippedWithoutReason(): SessionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE skipped = 1 AND skip_reason IS NULL AND error IS NULL${this.servingGate()}`,
      )
      .all() as SessionRow[];
  }

  // Whether another copy of this session (same id, another project folder) was
  // already dealt with: it holds or held a note (live, rejected, pruned or
  // archived), is on reconcile's own retry list, or got a not-kept verdict.
  // liveCopyOf() sees only live notes, so a rejected one could come back.
  hasSettledCopy(path: string): boolean {
    const sessionId = sessionKeyOf(path);
    if (sessionId === null) return false;
    const rows = this.db
      .prepare(
        `SELECT path FROM sessions
         WHERE path LIKE ? AND path <> ?
           AND (skipped = 0 OR skip_reason = 'not-kept'
                OR rejected_at IS NOT NULL OR pruned_at IS NOT NULL)`,
      )
      .all(`%/${sessionId}.jsonl`, path) as Array<{ path: string }>;
    // LIKE also matches a longer basename ending in the id; keep exact ones.
    return rows.some((r) => sessionKeyOf(r.path) === sessionId);
  }

  // A failure must record its error WITHOUT bumping the stored hash — the
  // hash means "this exact transcript distilled successfully", so writing it
  // on a failed attempt makes isProcessed() true and hides the session from
  // every future `vir run`. First-ever failure: the row is inserted with the
  // attempted hash (content null keeps it reconcile-eligible, and run won't
  // hammer a transcript that has never succeeded). Re-distill failure: the
  // previous hash + content survive untouched, so the changed transcript
  // stays run-eligible and the old note stays recoverable.
  recordError(path: string, hash: string, error: string): void {
    this.db
      .prepare(
        `INSERT INTO sessions (path, hash, processed_at, skipped, note_paths, error, attempts)
         VALUES (?, ?, ?, 0, '[]', ?, 1)
         ON CONFLICT(path) DO UPDATE SET
           processed_at = excluded.processed_at,
           skipped = 0,
           error = excluded.error,
           attempts = COALESCE(sessions.attempts, 0) + 1`,
      )
      .run(path, hash, new Date().toISOString(), error);
  }

  // True once the session has burned MAX_DISTILL_ATTEMPTS consecutive
  // failures — `vir run` skips it; `vir reconcile --force` is the only retry.
  retryExhausted(path: string): boolean {
    const row = this.db
      .prepare(`SELECT COALESCE(attempts, 0) AS attempts FROM sessions WHERE path = ?`)
      .get(path) as { attempts: number } | undefined;
    return row !== undefined && row.attempts >= MAX_DISTILL_ATTEMPTS;
  }

  // A re-processed session whose new bytes were skipped (filter or low
  // confidence) keeps its existing note: record the bytes as seen so they are
  // not re-classified every run, and clear any error from a failed re-distill
  // so the last good note is served again.
  keepNote(path: string, hash: string): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET hash = ?, processed_at = ?, error = NULL, attempts = 0
         WHERE path = ?`,
      )
      .run(hash, new Date().toISOString(), path);
  }

  // Rescue for orphaned rows whose source transcript is gone: drop the stale
  // error so the surviving content is visible to listDistilled again.
  clearError(path: string): void {
    this.db.prepare(`UPDATE sessions SET error = NULL WHERE path = ?`).run(path);
  }

  // Distilled notes that still have no embedding — the exact complement of
  // getEmbeddings()'s filter (same gates, but `embedding IS NULL`). A row here,
  // once embedded, becomes a getEmbeddings() hit. Drives the self-heal sweep and
  // the "pending embedding" count. Pure-function counterpart
  // `selectEmbeddingTargets` mirrors this SQL for unit tests against fixtures.
  // Empty/errored rows are reconcile's domain, not ours — never embed nothing.
  listEmbeddingTargets(): EmbeddingTargetRow[] {
    return this.db
      .prepare(
        `SELECT path, content, skipped, error, embedding, topic, category, archived
         FROM sessions
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND content != ''
           AND embedding IS NULL
           AND topic IS NOT NULL
           AND category IS NOT NULL
           AND COALESCE(archived, 0) = 0${this.servingGate()}`,
      )
      .all() as EmbeddingTargetRow[];
  }

  // Topic pages still without an embedding — the topics-table complement of
  // getTopicEmbeddings(). A `vir compose` while Ollama was down leaves the
  // embedding NULL, which makes the topic invisible to the embedding-search
  // path; the self-heal sweep back-fills these next run. Mirrors
  // listEmbeddingTargets; pure counterpart `selectTopicEmbeddingTargets`. Guards
  // a missing topics table (the read-only MCP path skips migrations).
  listTopicEmbeddingTargets(): TopicEmbeddingTargetRow[] {
    if (!this.hasTopicsTable()) return [];
    return this.db
      .prepare(
        `SELECT id, content, embedding
         FROM topics
         WHERE embedding IS NULL
           AND content IS NOT NULL
           AND content != ''`,
      )
      .all() as TopicEmbeddingTargetRow[];
  }

  record(opts: {
    path: string;
    hash: string;
    skipped: boolean;
    notePaths: string[];
    error?: string | null;
    content?: string | null;
    category?: string | null;
    topic?: string | null;
    project?: string | null;
    confidence?: number | null;
    startedAt?: string | null;
    skipReason?: SkipReason | null;
    skipDetail?: string | null;
    entrypoint?: string | null;
    lesson?: string | null;
  }): void {
    this.db
      .prepare(
        // skip_reason is a direct assignment, not COALESCE: a successful
        // distill (or any later record without a reason) must CLEAR a stale
        // project-pending/excluded stamp, never preserve it. entrypoint IS
        // COALESCEd — it's a fact about the transcript, not run state, so a
        // caller that doesn't know it must not wipe it. lesson belongs to the
        // content: a record carrying new content replaces it (a null clears a
        // stale one), a record without content keeps it.
        `INSERT INTO sessions (
           path, hash, processed_at, skipped, note_paths, error,
           content, category, topic, project, confidence, started_at,
           skip_reason, skip_detail, entrypoint, lesson
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           hash = excluded.hash,
           processed_at = excluded.processed_at,
           skipped = excluded.skipped,
           note_paths = excluded.note_paths,
           error = excluded.error,
           skip_reason = excluded.skip_reason,
           skip_detail = excluded.skip_detail,
           entrypoint = COALESCE(excluded.entrypoint, sessions.entrypoint),
           lesson = CASE WHEN excluded.content IS NOT NULL
                         THEN excluded.lesson ELSE sessions.lesson END,
           content = COALESCE(excluded.content, sessions.content),
           category = COALESCE(excluded.category, sessions.category),
           topic = COALESCE(excluded.topic, sessions.topic),
           project = COALESCE(excluded.project, sessions.project),
           confidence = COALESCE(excluded.confidence, sessions.confidence),
           started_at = COALESCE(excluded.started_at, sessions.started_at),
           attempts = 0`,
      )
      .run(
        opts.path,
        opts.hash,
        new Date().toISOString(),
        opts.skipped ? 1 : 0,
        JSON.stringify(opts.notePaths),
        opts.error ?? null,
        opts.content ?? null,
        opts.category ?? null,
        opts.topic ?? null,
        opts.project ?? null,
        opts.confidence ?? null,
        opts.startedAt ?? null,
        opts.skipReason ?? null,
        opts.skipDetail ?? null,
        opts.entrypoint ?? null,
        opts.lesson ?? null,
      );
  }

  // Skipped agent transcripts grouped by launch entrypoint — feeds the
  // doctor's informational line ("67 skipped · entrypoints: sdk-py").
  countAgentEntrypoints(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(entrypoint, '(unknown)') AS ep, COUNT(*) AS c
         FROM sessions
         WHERE skip_reason = 'agent-transcript'
         GROUP BY ep`,
      )
      .all() as Array<{ ep: string; c: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.ep] = r.c;
    return out;
  }

  listDistilled(): DistilledRow[] {
    // The MCP server opens the DB read-only and skips migrations, so a DB from
    // before the lesson column must still list.
    const lesson = this.columnsOf("sessions").has("lesson") ? "lesson" : "NULL AS lesson";
    const rows = this.db
      .prepare(
        `SELECT path, content, category, topic, project, confidence, started_at, ${lesson}
         FROM sessions
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND category IS NOT NULL
           AND topic IS NOT NULL
           AND COALESCE(archived, 0) = 0${this.servingGate()}`,
      )
      .all() as Array<{
      path: string;
      content: string;
      category: string;
      topic: string;
      project: string | null;
      confidence: number | null;
      started_at: string | null;
      lesson: string | null;
    }>;
    return rows.map((r) => ({
      path: r.path,
      sessionId: deriveSessionId(r.path),
      startedAt: r.started_at,
      category: r.category as Category,
      topic: r.topic,
      project: r.project ?? "",
      confidence: r.confidence ?? 0,
      content: r.content,
      lesson: r.lesson,
    }));
  }

  // Every non-archived row's stored content, pruned and rejected included: a
  // content migration must reach rows that are not rendered today, or a later
  // restore renders the unmigrated text. `serving` is true where listDistilled
  // would return the row's state.
  listStoredContent(): Array<{ path: string; content: string; serving: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT path, content,
                CASE WHEN 1 = 1${this.servingGate()} THEN 1 ELSE 0 END AS serving
         FROM sessions
         WHERE content IS NOT NULL
           AND COALESCE(archived, 0) = 0`,
      )
      .all() as Array<{ path: string; content: string; serving: number }>;
    return rows.map((r) => ({
      path: r.path,
      content: r.content,
      serving: r.serving === 1,
    }));
  }

  stats(): {
    total: number;
    skipped: number;
    distilled: number;
    errored: number;
    lastRun: string | null;
  } {
    const total = (
      this.db.prepare("SELECT COUNT(*) as c FROM sessions").get() as {
        c: number;
      }
    ).c;
    const skipped = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM sessions WHERE skipped = 1")
        .get() as { c: number }
    ).c;
    const errored = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM sessions WHERE error IS NOT NULL")
        .get() as { c: number }
    ).c;
    const lastRow = this.db
      .prepare(
        "SELECT processed_at FROM sessions ORDER BY processed_at DESC LIMIT 1",
      )
      .get() as { processed_at: string } | undefined;
    return {
      total,
      skipped,
      distilled: total - skipped - errored,
      errored,
      lastRun: lastRow?.processed_at ?? null,
    };
  }

  // Every column below arrived in a migration, and the read-only path skips
  // migrations — so an upgraded-but-never-written DB has none of them and the
  // query dies with "no such column", taking the whole vir_status tool with
  // it. No columns means no distilled rows to count: degrade to empty stats,
  // which is what the aggregation below produces from zero rows anyway.
  private static readonly STATS_COLUMNS = [
    "category",
    "project",
    "confidence",
    "started_at",
    "content",
    "archived",
  ];

  getStats(): KnowledgeStats {
    const cols = this.columnsOf("sessions");
    const ready = StateDb.STATS_COLUMNS.every((c) => cols.has(c));
    const rows = (
      ready
        ? this.db
            .prepare(
              `SELECT category, project, confidence, started_at
         FROM sessions
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND COALESCE(archived, 0) = 0${this.servingGate()}`,
            )
            .all()
        : []
    ) as Array<{
      category: string | null;
      project: string | null;
      confidence: number | null;
      started_at: string | null;
    }>;

    const byProject: Record<string, ProjectStats> = {};
    const byCategory: Record<string, number> = {
      pattern: 0,
      gotcha: 0,
      decision: 0,
      tool: 0,
    };
    let confSum = 0;
    let confCount = 0;
    let highConf = 0;
    let lowConf = 0;
    let oldest: string | null = null;
    let newest: string | null = null;

    const projectConfSum: Record<string, number> = {};
    const projectConfCount: Record<string, number> = {};

    for (const r of rows) {
      const cat = r.category ?? "";
      const proj = r.project ?? "unknown";
      const conf = typeof r.confidence === "number" ? r.confidence : 0;
      const started = r.started_at;

      if (cat in byCategory) byCategory[cat] = (byCategory[cat] ?? 0) + 1;

      let p = byProject[proj];
      if (!p) {
        p = {
          total: 0,
          patterns: 0,
          gotchas: 0,
          decisions: 0,
          tools: 0,
          avgConfidence: 0,
          lastSeen: "",
        };
        byProject[proj] = p;
        projectConfSum[proj] = 0;
        projectConfCount[proj] = 0;
      }
      p.total += 1;
      if (cat === "pattern") p.patterns += 1;
      else if (cat === "gotcha") p.gotchas += 1;
      else if (cat === "decision") p.decisions += 1;
      else if (cat === "tool") p.tools += 1;
      projectConfSum[proj] = (projectConfSum[proj] ?? 0) + conf;
      projectConfCount[proj] = (projectConfCount[proj] ?? 0) + 1;
      if (started && (p.lastSeen === "" || started > p.lastSeen)) {
        p.lastSeen = started;
      }

      confSum += conf;
      confCount += 1;
      if (conf >= 0.8) highConf += 1;
      if (conf < 0.5) lowConf += 1;

      if (started) {
        if (oldest === null || started < oldest) oldest = started;
        if (newest === null || started > newest) newest = started;
      }
    }

    for (const proj of Object.keys(byProject)) {
      const sum = projectConfSum[proj] ?? 0;
      const n = projectConfCount[proj] ?? 0;
      const p = byProject[proj];
      if (p) p.avgConfidence = n > 0 ? sum / n : 0;
    }

    return {
      total: confCount,
      byProject,
      byCategory,
      avgConfidence: confCount > 0 ? confSum / confCount : 0,
      highConf,
      lowConf,
      oldestNote: oldest ?? "",
      newestNote: newest ?? "",
    };
  }

  // Embedding storage is keyed by sessionId (the JSONL basename), since callers
  // typically have that handy and not the full path. Match suffix-anchored:
  // `path LIKE '%/<sessionId>.jsonl'`.
  storeEmbedding(
    sessionId: string,
    embedding: number[],
    provenance: EmbeddingProvenance,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE sessions SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE path LIKE ?",
        )
        .run(
          JSON.stringify(embedding),
          provenance.model,
          provenance.dim,
          `%/${sessionId}.jsonl`,
        ).changes > 0
    );
  }

  getEmbeddings(vaultRoot: string): EmbeddingRow[] {
    const prov = this.hasProvenance("sessions");
    const rows = this.db
      .prepare(
        `SELECT path, embedding, topic, category, project${prov ? ", embedding_model, embedding_dim" : ""}
         FROM sessions
         WHERE skipped = 0
           AND error IS NULL
           AND embedding IS NOT NULL
           AND COALESCE(archived, 0) = 0
           AND topic IS NOT NULL
           AND category IS NOT NULL${this.servingGate()}`,
      )
      .all() as Array<{
      path: string;
      embedding: string;
      topic: string;
      category: string;
      project: string | null;
      embedding_model?: string | null;
      embedding_dim?: number | null;
    }>;

    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      const sessionId = deriveSessionId(r.path);
      const dir = `${r.category}s`;
      const filePath = `${vaultRoot}/${dir}/${makeSlug(r.topic, sessionId)}.md`;
      out.push({
        sessionId,
        topic: r.topic,
        category: r.category,
        project: r.project ?? "",
        filePath,
        embedding: vec,
        embeddingModel: r.embedding_model ?? LEGACY_EMBEDDING_PROVENANCE.model,
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  archive(path: string): void {
    this.db
      .prepare("UPDATE sessions SET archived = 1 WHERE path = ?")
      .run(path);
  }

  // New content invalidates the stored vector — NULL it so the self-heal sweep
  // re-embeds. The sweep only fills NULLs, so a stale non-NULL embedding here
  // would never heal (the 0.8.2-class blind spot, on the UPDATE path).
  // A lesson for an existing note (`sync-claude --backfill-lessons`). "" means
  // the model found no rule: asked once, not re-asked; readers fall back.
  setLesson(path: string, lesson: string): void {
    this.db.prepare("UPDATE sessions SET lesson = ? WHERE path = ?").run(lesson, path);
  }

  updateContent(path: string, content: string): void {
    this.db
      .prepare(
        "UPDATE sessions SET content = ?, embedding = NULL, embedding_model = NULL, embedding_dim = NULL WHERE path = ?",
      )
      .run(content, path);
  }

  reset(): void {
    this.db.exec("DELETE FROM sessions");
  }

  // ── articles ────────────────────────────────────────────────────────────
  // Articles live in their own table so the article taxonomy
  // (concept/technique/reference/opinion) never pollutes session listings,
  // stats, or the rewrite path. Read methods guard against a missing table:
  // the read-only MCP path skips migrations, so an install that upgraded but
  // never ran a writable pass won't have the articles table yet.

  private hasArticlesTable(): boolean {
    try {
      const r = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='articles'",
        )
        .get();
      return r !== undefined;
    } catch {
      return false;
    }
  }

  isArticleProcessed(path: string, hash: string): boolean {
    if (!this.hasArticlesTable()) return false;
    const row = this.db
      .prepare("SELECT hash, error, attempts FROM articles WHERE path = ?")
      .get(path) as
      | { hash: string; error: string | null; attempts: number }
      | undefined;
    // An errored row is retried until it has failed MAX_DISTILL_ATTEMPTS times
    // on these bytes; a changed file has a new hash and starts over.
    return (
      row !== undefined &&
      row.hash === hash &&
      (row.error === null || row.attempts >= MAX_DISTILL_ATTEMPTS)
    );
  }

  recordArticle(opts: {
    path: string;
    hash: string;
    skipped: boolean;
    notePath?: string | null;
    error?: string | null;
    content?: string | null;
    category?: string | null;
    title?: string | null;
    url?: string | null;
    author?: string | null;
    published?: string | null;
    confidence?: number | null;
    distilledAt?: string | null;
  }): void {
    this.db
      .prepare(
        // attempts: an error on the same bytes counts up, an error on new
        // bytes counts from 1, and any success or skip resets it.
        `INSERT INTO articles (
           path, hash, processed_at, skipped, note_path, error,
           content, category, title, url, author, published,
           confidence, distilled_at, attempts
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           attempts = CASE
             WHEN excluded.error IS NULL THEN 0
             WHEN articles.hash = excluded.hash THEN articles.attempts + 1
             ELSE 1
           END,
           hash = excluded.hash,
           processed_at = excluded.processed_at,
           skipped = excluded.skipped,
           error = excluded.error,
           note_path = COALESCE(excluded.note_path, articles.note_path),
           content = COALESCE(excluded.content, articles.content),
           category = COALESCE(excluded.category, articles.category),
           title = COALESCE(excluded.title, articles.title),
           url = COALESCE(excluded.url, articles.url),
           author = COALESCE(excluded.author, articles.author),
           published = COALESCE(excluded.published, articles.published),
           confidence = COALESCE(excluded.confidence, articles.confidence),
           distilled_at = COALESCE(excluded.distilled_at, articles.distilled_at)`,
      )
      .run(
        opts.path,
        opts.hash,
        new Date().toISOString(),
        opts.skipped ? 1 : 0,
        opts.notePath ?? null,
        opts.error ?? null,
        opts.content ?? null,
        opts.category ?? null,
        opts.title ?? null,
        opts.url ?? null,
        opts.author ?? null,
        opts.published ?? null,
        opts.confidence ?? null,
        opts.distilledAt ?? null,
        opts.error ? 1 : 0,
      );
  }

  listArticles(): ArticleRow[] {
    if (!this.hasArticlesTable()) return [];
    const rows = this.db
      .prepare(
        `SELECT path, note_path, title, url, author, published,
                category, confidence, distilled_at, content
         FROM articles
         WHERE skipped = 0 AND error IS NULL AND content IS NOT NULL`,
      )
      .all() as Array<{
      path: string;
      note_path: string | null;
      title: string | null;
      url: string | null;
      author: string | null;
      published: string | null;
      category: string | null;
      confidence: number | null;
      distilled_at: string | null;
      content: string;
    }>;
    return rows.map((r) => ({
      path: r.path,
      notePath: r.note_path,
      title: r.title ?? "",
      url: r.url,
      author: r.author,
      published: r.published,
      category: r.category ?? "",
      confidence: r.confidence ?? 0,
      distilledAt: r.distilled_at,
      content: r.content,
    }));
  }

  // Articles still without an embedding — the articles-table complement of
  // getArticleEmbeddings(). A write-time Ollama outage leaves `embedding` NULL,
  // making the article invisible to the embedding-search path; the self-heal
  // sweep (and `vir embed`) back-fills these. Mirrors getArticleEmbeddings'
  // gates exactly (skipped=0, error null, note_path set) so the target set is
  // precisely the rows that become retrievable once embedded — plus content,
  // which we need to embed. Pure counterpart `selectArticleEmbeddingTargets`.
  // Guards a missing articles table (read-only MCP path skips migrations).
  listArticleEmbeddingTargets(): ArticleEmbeddingTargetRow[] {
    if (!this.hasArticlesTable()) return [];
    return this.db
      .prepare(
        `SELECT path, note_path AS notePath, content, skipped, error, embedding
         FROM articles
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND content != ''
           AND embedding IS NULL
           AND note_path IS NOT NULL`,
      )
      .all() as ArticleEmbeddingTargetRow[];
  }

  storeArticleEmbedding(
    path: string,
    embedding: number[],
    provenance: EmbeddingProvenance,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE articles SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE path = ?",
        )
        .run(JSON.stringify(embedding), provenance.model, provenance.dim, path).changes > 0
    );
  }

  // Article embeddings, shaped like session EmbeddingRow so the retriever can
  // concat both lists. filePath is the stored note path; project is empty
  // (articles have no project), category is the article taxonomy.
  getArticleEmbeddings(): EmbeddingRow[] {
    if (!this.hasArticlesTable()) return [];
    const prov = this.hasProvenance("articles");
    const rows = this.db
      .prepare(
        `SELECT note_path, embedding, title, category${prov ? ", embedding_model, embedding_dim" : ""}
         FROM articles
         WHERE skipped = 0
           AND error IS NULL
           AND embedding IS NOT NULL
           AND note_path IS NOT NULL`,
      )
      .all() as Array<{
      note_path: string;
      embedding: string;
      title: string | null;
      category: string | null;
      embedding_model?: string | null;
      embedding_dim?: number | null;
    }>;

    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      out.push({
        sessionId: deriveSessionId(r.note_path),
        topic: r.title ?? "",
        category: r.category ?? "",
        project: "",
        filePath: r.note_path,
        embedding: vec,
        embeddingModel: r.embedding_model ?? LEGACY_EMBEDDING_PROVENANCE.model,
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  // ── meetings ──────────────────────────────────────────────────────────────
  // Notes handed over by `vir ingest` (Muninn). Their own table, keyed by the
  // source's own note id, so a rerun or a renamed source file updates one row
  // and one vault note. Read methods guard a missing table for the read-only
  // MCP path, which skips migrations.

  private hasMeetingsTable(): boolean {
    try {
      return (
        this.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='meetings'",
          )
          .get() !== undefined
      );
    } catch {
      return false;
    }
  }

  // Upsert by id. A content change NULLs the embedding in the same statement,
  // so a stale vector can never outlive the text it was built from (the sweep
  // only fills NULLs). Unchanged content keeps the vector.
  recordMeeting(opts: {
    id: string;
    source: string;
    sourcePath: string;
    kind: string | null;
    title: string;
    date: string | null;
    project: string | null;
    notePath: string;
    content: string;
  }): { created: boolean; contentChanged: boolean } {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const prev = this.db
        .prepare("SELECT content FROM meetings WHERE id = ?")
        .get(opts.id) as { content: string } | undefined;
      this.db
        .prepare(
          `INSERT INTO meetings (
             id, source, source_path, kind, title, date, project,
             note_path, content, ingested_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             embedding = CASE WHEN meetings.content = excluded.content
                              THEN meetings.embedding ELSE NULL END,
             embedding_model = CASE WHEN meetings.content = excluded.content
                              THEN meetings.embedding_model ELSE NULL END,
             embedding_dim = CASE WHEN meetings.content = excluded.content
                              THEN meetings.embedding_dim ELSE NULL END,
             source = excluded.source,
             source_path = excluded.source_path,
             kind = excluded.kind,
             title = excluded.title,
             date = excluded.date,
             project = excluded.project,
             note_path = excluded.note_path,
             content = excluded.content,
             updated_at = excluded.updated_at`,
        )
        .run(
          opts.id,
          opts.source,
          opts.sourcePath,
          opts.kind,
          opts.title,
          opts.date,
          opts.project,
          opts.notePath,
          opts.content,
          now,
          now,
        );
      return {
        created: prev === undefined,
        contentChanged: prev === undefined || prev.content !== opts.content,
      };
    })();
  }

  getMeeting(id: string): MeetingRow | null {
    if (!this.hasMeetingsTable()) return null;
    return this.listMeetingsWhere("WHERE id = ?", [id])[0] ?? null;
  }

  // Scoped to the source, so one app's cleanup can't delete another's note.
  deleteMeeting(id: string, source: string): boolean {
    if (!this.hasMeetingsTable()) return false;
    return this.db.prepare("DELETE FROM meetings WHERE id = ? AND source = ?").run(id, source).changes > 0;
  }

  listMeetings(): MeetingRow[] {
    if (!this.hasMeetingsTable()) return [];
    return this.listMeetingsWhere("", []);
  }

  private listMeetingsWhere(where: string, params: string[]): MeetingRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, source, source_path, kind, title, date, project, note_path,
                content, ingested_at, updated_at, embedding IS NOT NULL AS has_emb
         FROM meetings ${where}`,
      )
      .all(...params) as Array<{
      id: string;
      source: string;
      source_path: string;
      kind: string | null;
      title: string;
      date: string | null;
      project: string | null;
      note_path: string;
      content: string;
      ingested_at: string;
      updated_at: string;
      has_emb: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      source: r.source,
      sourcePath: r.source_path,
      kind: r.kind,
      title: r.title,
      date: r.date,
      project: r.project,
      notePath: r.note_path,
      content: r.content,
      ingestedAt: r.ingested_at,
      updatedAt: r.updated_at,
      hasEmbedding: r.has_emb === 1,
    }));
  }

  // Exact complement of getMeetingEmbeddings(): the rows the sweep and
  // `vir embed` back-fill.
  listMeetingEmbeddingTargets(): MeetingEmbeddingTargetRow[] {
    if (!this.hasMeetingsTable()) return [];
    return this.db
      .prepare(
        `SELECT id, note_path AS notePath, content FROM meetings
         WHERE embedding IS NULL AND content != ''`,
      )
      .all() as MeetingEmbeddingTargetRow[];
  }

  storeMeetingEmbedding(
    id: string,
    embedding: number[],
    provenance: EmbeddingProvenance,
  ): boolean {
    if (!this.hasMeetingsTable()) return false;
    return (
      this.db
        .prepare(
          "UPDATE meetings SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?",
        )
        .run(JSON.stringify(embedding), provenance.model, provenance.dim, id)
        .changes > 0
    );
  }

  // Shaped like session EmbeddingRow so the retriever concats it with the
  // other layers. category follows the source: "capture" or "meeting".
  getMeetingEmbeddings(): EmbeddingRow[] {
    if (!this.hasMeetingsTable()) return [];
    const rows = this.db
      .prepare(
        `SELECT source, note_path, embedding, title, project, embedding_model, embedding_dim
         FROM meetings WHERE embedding IS NOT NULL`,
      )
      .all() as Array<{
      source: string;
      note_path: string;
      embedding: string;
      title: string;
      project: string | null;
      embedding_model: string | null;
      embedding_dim: number | null;
    }>;
    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      out.push({
        sessionId: deriveSessionId(r.note_path),
        topic: r.title,
        category: r.source === "capture" ? "capture" : "meeting",
        project: r.project ?? "",
        filePath: r.note_path,
        embedding: vec,
        embeddingModel: r.embedding_model ?? LEGACY_EMBEDDING_PROVENANCE.model,
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  // ── pdfs ──────────────────────────────────────────────────────────────────
  // PDFs live in their own table so the pdf taxonomy (paper/reference/notes/
  // other) never pollutes session/article listings, stats, or the rewrite path.
  // Read methods guard a missing table — the read-only MCP path skips migrations,
  // so an install that upgraded but never ran a writable pass won't have it yet.

  private hasPdfsTable(): boolean {
    try {
      const r = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='pdfs'",
        )
        .get();
      return r !== undefined;
    } catch {
      return false;
    }
  }

  isPdfProcessed(path: string, hash: string): boolean {
    if (!this.hasPdfsTable()) return false;
    const row = this.db
      .prepare("SELECT hash, error, attempts FROM pdfs WHERE path = ?")
      .get(path) as
      | { hash: string; error: string | null; attempts: number }
      | undefined;
    // An errored row is retried until it has failed MAX_DISTILL_ATTEMPTS times
    // on these bytes; a changed file has a new hash and starts over.
    return (
      row !== undefined &&
      row.hash === hash &&
      (row.error === null || row.attempts >= MAX_DISTILL_ATTEMPTS)
    );
  }

  recordPdf(opts: {
    path: string;
    hash: string;
    skipped: boolean;
    notePath?: string | null;
    error?: string | null;
    content?: string | null;
    category?: string | null;
    title?: string | null;
    pages?: number | null;
    confidence?: number | null;
    distilledAt?: string | null;
  }): void {
    this.db
      .prepare(
        // attempts: same contract as recordArticle.
        `INSERT INTO pdfs (
           path, hash, processed_at, skipped, note_path, error,
           content, category, title, pages, confidence, distilled_at, attempts
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           attempts = CASE
             WHEN excluded.error IS NULL THEN 0
             WHEN pdfs.hash = excluded.hash THEN pdfs.attempts + 1
             ELSE 1
           END,
           hash = excluded.hash,
           processed_at = excluded.processed_at,
           skipped = excluded.skipped,
           error = excluded.error,
           note_path = COALESCE(excluded.note_path, pdfs.note_path),
           content = COALESCE(excluded.content, pdfs.content),
           category = COALESCE(excluded.category, pdfs.category),
           title = COALESCE(excluded.title, pdfs.title),
           pages = COALESCE(excluded.pages, pdfs.pages),
           confidence = COALESCE(excluded.confidence, pdfs.confidence),
           distilled_at = COALESCE(excluded.distilled_at, pdfs.distilled_at)`,
      )
      .run(
        opts.path,
        opts.hash,
        new Date().toISOString(),
        opts.skipped ? 1 : 0,
        opts.notePath ?? null,
        opts.error ?? null,
        opts.content ?? null,
        opts.category ?? null,
        opts.title ?? null,
        opts.pages ?? null,
        opts.confidence ?? null,
        opts.distilledAt ?? null,
        opts.error ? 1 : 0,
      );
  }

  listPdfs(): PdfRow[] {
    if (!this.hasPdfsTable()) return [];
    const rows = this.db
      .prepare(
        `SELECT path, note_path, title, category, pages,
                confidence, distilled_at, content
         FROM pdfs
         WHERE skipped = 0 AND error IS NULL AND content IS NOT NULL`,
      )
      .all() as Array<{
      path: string;
      note_path: string | null;
      title: string | null;
      category: string | null;
      pages: number | null;
      confidence: number | null;
      distilled_at: string | null;
      content: string;
    }>;
    return rows.map((r) => ({
      path: r.path,
      notePath: r.note_path,
      title: r.title ?? "",
      category: r.category ?? "",
      pages: r.pages,
      confidence: r.confidence ?? 0,
      distilledAt: r.distilled_at,
      content: r.content,
    }));
  }

  // PDFs still without an embedding — the pdfs-table complement of
  // getPdfEmbeddings(). Mirrors getPdfEmbeddings' gates exactly (skipped=0, error
  // null, note_path set) so the target set is precisely the rows that become
  // retrievable once embedded. Pure counterpart `selectPdfEmbeddingTargets`.
  listPdfEmbeddingTargets(): PdfEmbeddingTargetRow[] {
    if (!this.hasPdfsTable()) return [];
    return this.db
      .prepare(
        `SELECT path, note_path AS notePath, content, skipped, error, embedding
         FROM pdfs
         WHERE skipped = 0
           AND error IS NULL
           AND content IS NOT NULL
           AND content != ''
           AND embedding IS NULL
           AND note_path IS NOT NULL`,
      )
      .all() as PdfEmbeddingTargetRow[];
  }

  storePdfEmbedding(
    path: string,
    embedding: number[],
    provenance: EmbeddingProvenance,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE pdfs SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE path = ?",
        )
        .run(JSON.stringify(embedding), provenance.model, provenance.dim, path).changes > 0
    );
  }

  // PDF embeddings, shaped like session/article EmbeddingRow so the retriever can
  // concat all sources. filePath is the stored note path; project is empty (PDFs
  // have no project), category is the pdf taxonomy.
  getPdfEmbeddings(): EmbeddingRow[] {
    if (!this.hasPdfsTable()) return [];
    const prov = this.hasProvenance("pdfs");
    const rows = this.db
      .prepare(
        `SELECT note_path, embedding, title, category${prov ? ", embedding_model, embedding_dim" : ""}
         FROM pdfs
         WHERE skipped = 0
           AND error IS NULL
           AND embedding IS NOT NULL
           AND note_path IS NOT NULL`,
      )
      .all() as Array<{
      note_path: string;
      embedding: string;
      title: string | null;
      category: string | null;
      embedding_model?: string | null;
      embedding_dim?: number | null;
    }>;

    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      out.push({
        sessionId: deriveSessionId(r.note_path),
        topic: r.title ?? "",
        category: r.category ?? "",
        project: "",
        filePath: r.note_path,
        embedding: vec,
        embeddingModel: r.embedding_model ?? LEGACY_EMBEDDING_PROVENANCE.model,
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  // Topic embeddings, shaped like the session/article EmbeddingRow so the
  // retriever can concat all three into one candidate pool. Topics store no
  // note_path, so the file path is derived from the id (slug) + the configured
  // topics dir — exactly matching writeTopic's join(root, topicsDir, slug.md) so
  // the retriever reads the right file. category is the fixed "topic" taxonomy;
  // project is empty. Guards a missing topics table like the article getter.
  getTopicEmbeddings(vaultRoot: string, topicsDir: string): EmbeddingRow[] {
    if (!this.hasTopicsTable()) return [];
    const prov = this.hasProvenance("topics");
    const rows = this.db
      .prepare(
        `SELECT id, embedding, title${prov ? ", embedding_model, embedding_dim" : ""}
         FROM topics
         WHERE embedding IS NOT NULL`,
      )
      .all() as Array<{
      id: string;
      embedding: string;
      title: string;
      embedding_model?: string | null;
      embedding_dim?: number | null;
    }>;

    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      out.push({
        sessionId: r.id,
        topic: r.title,
        category: "topic",
        project: "",
        filePath: join(vaultRoot, topicsDir, `${r.id}.md`),
        embedding: vec,
        embeddingModel: r.embedding_model ?? LEGACY_EMBEDDING_PROVENANCE.model,
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  // ── topics ──────────────────────────────────────────────────────────────
  // Synthesized topic pages (`vir compose`). Their own table so the `topic`
  // taxonomy never pollutes session/article listings, stats, or the rewrite
  // path. Read methods guard against a missing table — the read-only MCP path
  // skips migrations, so an upgraded-but-never-rewritten install lacks it.

  private hasTopicsTable(): boolean {
    try {
      const r = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='topics'",
        )
        .get();
      return r !== undefined;
    } catch {
      return false;
    }
  }

  getTopic(id: string): TopicRow | undefined {
    if (!this.hasTopicsTable()) return undefined;
    const r = this.db
      .prepare("SELECT * FROM topics WHERE id = ?")
      .get(id) as
      | {
          id: string;
          topic_text: string;
          title: string;
          content: string;
          source_note_ids: string;
          confidence: number | null;
          model: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!r) return undefined;
    return mapTopicRow(r);
  }

  recordTopic(opts: {
    id: string;
    topicText: string;
    title: string;
    content: string;
    sourceNoteIds: string[];
    confidence?: number | null;
    model: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    // ON CONFLICT preserves created_at (re-composing a topic keeps its birth
    // date) and bumps updated_at — the idempotency contract from the spec.
    this.db
      .prepare(
        `INSERT INTO topics (
           id, topic_text, title, content, source_note_ids,
           confidence, model, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           topic_text = excluded.topic_text,
           title = excluded.title,
           content = excluded.content,
           source_note_ids = excluded.source_note_ids,
           confidence = excluded.confidence,
           model = excluded.model,
           updated_at = excluded.updated_at`,
      )
      .run(
        opts.id,
        opts.topicText,
        opts.title,
        opts.content,
        JSON.stringify(opts.sourceNoteIds),
        opts.confidence ?? null,
        opts.model,
        opts.createdAt,
        opts.updatedAt,
      );
  }

  listTopics(): TopicRow[] {
    if (!this.hasTopicsTable()) return [];
    const rows = this.db
      .prepare(
        `SELECT id, topic_text, title, content, source_note_ids,
                confidence, model, created_at, updated_at
         FROM topics`,
      )
      .all() as Array<{
      id: string;
      topic_text: string;
      title: string;
      content: string;
      source_note_ids: string;
      confidence: number | null;
      model: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map(mapTopicRow);
  }

  // Topic vectors join the retriever's embedding pool (getTopicEmbeddings →
  // searchByEmbedding, since 0.8.3), so topic pages are searchable.
  storeTopicEmbedding(
    id: string,
    embedding: number[],
    provenance: EmbeddingProvenance,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE topics SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?",
        )
        .run(JSON.stringify(embedding), provenance.model, provenance.dim, id).changes > 0
    );
  }

  // ── Connect pass: insights ──────────────────────────────────────────────
  // Guarded like hasTopicsTable: the read-only MCP path skips CREATE TABLE.
  private hasInsightsTable(): boolean {
    try {
      return (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='insights'")
          .get() !== undefined
      );
    } catch {
      return false;
    }
  }

  private static insightFromRow(r: Record<string, unknown>): InsightRow {
    const json = <T>(v: unknown, fallback: T): T => {
      if (typeof v !== "string") return fallback;
      try {
        return JSON.parse(v) as T;
      } catch {
        return fallback;
      }
    };
    return {
      id: String(r.id),
      slug: String(r.slug),
      insightType: "recurring-rule",
      status: r.status as InsightRow["status"],
      promotion: r.promotion as InsightRow["promotion"],
      scope: String(r.scope),
      rule: String(r.rule),
      why: String(r.why),
      memberSessionIds: json<string[]>(r.member_session_ids, []),
      memberHashes: json<string[]>(r.member_hashes, []),
      sources: json<string[]>(r.sources, []),
      evidence: json<InsightRow["evidence"]>(r.evidence, []),
      sessions: Number(r.sessions),
      projects: json<string[]>(r.projects, []),
      firstSeen: String(r.first_seen),
      lastSeen: String(r.last_seen),
      evidenceChanged: Number(r.evidence_changed) === 1,
      pending: r.pending === null ? null : json<InsightRow["pending"]>(r.pending, null),
      model: String(r.model),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listInsights(): InsightRow[] {
    if (!this.hasInsightsTable()) return [];
    return (this.db.prepare("SELECT * FROM insights ORDER BY created_at, id").all() as Array<Record<string, unknown>>)
      .map((r) => StateDb.insightFromRow(r));
  }

  getInsightBySlug(slug: string): InsightRow | null {
    if (!this.hasInsightsTable()) return null;
    const r = this.db.prepare("SELECT * FROM insights WHERE slug = ?").get(slug) as Record<string, unknown> | undefined;
    return r === undefined ? null : StateDb.insightFromRow(r);
  }

  upsertInsight(row: InsightRow): void {
    this.db
      .prepare(
        `INSERT INTO insights (id, slug, insight_type, status, promotion, scope, rule, why,
           member_session_ids, member_hashes, sources, evidence, sessions, projects,
           first_seen, last_seen, evidence_changed, pending, model, created_at, updated_at)
         VALUES (@id, @slug, @insight_type, @status, @promotion, @scope, @rule, @why,
           @member_session_ids, @member_hashes, @sources, @evidence, @sessions, @projects,
           @first_seen, @last_seen, @evidence_changed, @pending, @model, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET
           slug = excluded.slug, status = excluded.status, promotion = excluded.promotion,
           scope = excluded.scope, rule = excluded.rule, why = excluded.why,
           member_session_ids = excluded.member_session_ids, member_hashes = excluded.member_hashes,
           sources = excluded.sources, evidence = excluded.evidence, sessions = excluded.sessions,
           projects = excluded.projects, first_seen = excluded.first_seen, last_seen = excluded.last_seen,
           evidence_changed = excluded.evidence_changed, pending = excluded.pending,
           model = excluded.model, updated_at = excluded.updated_at`,
      )
      .run({
        id: row.id,
        slug: row.slug,
        insight_type: row.insightType,
        status: row.status,
        promotion: row.promotion,
        scope: row.scope,
        rule: row.rule,
        why: row.why,
        member_session_ids: JSON.stringify(row.memberSessionIds),
        member_hashes: JSON.stringify(row.memberHashes),
        sources: JSON.stringify(row.sources),
        evidence: JSON.stringify(row.evidence),
        sessions: row.sessions,
        projects: JSON.stringify(row.projects),
        first_seen: row.firstSeen,
        last_seen: row.lastSeen,
        evidence_changed: row.evidenceChanged ? 1 : 0,
        pending: row.pending === null ? null : JSON.stringify(row.pending),
        model: row.model,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
      });
  }

  setInsightEmbedding(id: string, vector: number[], prov: EmbeddingProvenance): void {
    this.db
      .prepare("UPDATE insights SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?")
      .run(JSON.stringify(vector), prov.model, prov.dim, id);
  }

  // Accepted rules whose vector is missing or from another model — they'd be
  // excluded by partitionByEmbeddingModel and vanish from embedding search.
  listInsightEmbeddingTargets(model: string): Array<{ id: string; rule: string; why: string }> {
    if (!this.hasInsightsTable()) return [];
    return this.db
      .prepare(
        `SELECT id, rule, why FROM insights
         WHERE status = 'accepted'
           AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?)`,
      )
      .all(model) as Array<{ id: string; rule: string; why: string }>;
  }

  // Rule vectors by insight id for one status — the connect pass matches a
  // reworded re-discovery against REJECTED rules by embedding.
  getInsightVectors(status: InsightRow["status"], model: string): Map<string, number[]> {
    const out = new Map<string, number[]>();
    if (!this.hasInsightsTable()) return out;
    const rows = this.db
      .prepare(
        "SELECT id, embedding FROM insights WHERE status = ? AND embedding IS NOT NULL AND embedding_model = ?",
      )
      .all(status, model) as Array<{ id: string; embedding: string }>;
    for (const r of rows) {
      try {
        const v = (JSON.parse(r.embedding) as unknown[]).map((x) => Number(x));
        if (v.every((n) => Number.isFinite(n))) out.set(r.id, v);
      } catch {
        continue;
      }
    }
    return out;
  }

  // Accepted rules join the retriever's embedding pool. Proposed and rejected
  // rules never do — this WHERE clause is the serving gate.
  getInsightEmbeddings(vaultRoot: string): EmbeddingRow[] {
    if (!this.hasInsightsTable()) return [];
    const rows = this.db
      .prepare(
        `SELECT id, slug, rule, embedding, embedding_model, embedding_dim FROM insights
         WHERE status = 'accepted' AND embedding IS NOT NULL`,
      )
      .all() as Array<{ id: string; slug: string; rule: string; embedding: string; embedding_model: string | null; embedding_dim: number | null }>;
    const out: EmbeddingRow[] = [];
    for (const r of rows) {
      let vec: number[];
      try {
        const parsed = JSON.parse(r.embedding) as unknown;
        if (!Array.isArray(parsed)) continue;
        vec = parsed.map((x) => Number(x));
        if (vec.some((n) => !Number.isFinite(n))) continue;
      } catch {
        continue;
      }
      out.push({
        sessionId: r.id,
        topic: r.rule,
        category: "insight",
        project: "",
        filePath: join(vaultRoot, "insights", "rules", `${r.slug}.md`),
        embedding: vec,
        embeddingModel: r.embedding_model ?? "",
        embeddingDim: r.embedding_dim ?? vec.length,
      });
    }
    return out;
  }

  // Connect-pass lesson vectors, cached by normalized-text hash so an
  // unchanged lesson is embedded once per model.
  storeLessonEmbedding(hash: string, model: string, vector: number[]): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO lesson_embeddings (content_hash, model, vector) VALUES (?, ?, ?)",
      )
      .run(hash, model, JSON.stringify(vector));
  }

  getLessonEmbeddings(hashes: string[], model: string): Map<string, number[]> {
    const out = new Map<string, number[]>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      if (chunk.length === 0) continue;
      const rows = this.db
        .prepare(
          `SELECT content_hash, vector FROM lesson_embeddings
           WHERE model = ? AND content_hash IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(model, ...chunk) as Array<{ content_hash: string; vector: string }>;
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.vector) as unknown;
          if (!Array.isArray(parsed)) continue;
          const vec = parsed.map((x) => Number(x));
          if (vec.some((n) => !Number.isFinite(n))) continue;
          out.set(r.content_hash, vec);
        } catch {
          continue;
        }
      }
    }
    return out;
  }

  close(): void {
    this.db.close();
  }
}

function mapTopicRow(r: {
  id: string;
  topic_text: string;
  title: string;
  content: string;
  source_note_ids: string;
  confidence: number | null;
  model: string;
  created_at: string;
  updated_at: string;
}): TopicRow {
  let sourceNoteIds: string[] = [];
  try {
    const parsed = JSON.parse(r.source_note_ids) as unknown;
    if (Array.isArray(parsed)) sourceNoteIds = parsed.map((x) => String(x));
  } catch {
    sourceNoteIds = [];
  }
  return {
    id: r.id,
    topicText: r.topic_text,
    title: r.title,
    content: r.content,
    sourceNoteIds,
    confidence: r.confidence,
    model: r.model,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function deriveSessionId(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.jsonl$/, "");
}

// The session id a transcript path can be deduplicated on: a UUID (Claude Code
// session) or `agent-<hex>` (subagent transcript). Any other file name is not
// unique across folders — every workflow run writes a `journal.jsonl` — so it
// keys nothing, and two such rows are never treated as one session.
const SESSION_KEY = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|agent-[0-9a-f]+)$/i;

export function sessionKeyOf(path: string): string | null {
  const id = deriveSessionId(path);
  return SESSION_KEY.test(id) ? id : null;
}

// A row that serves a note (before the pruned/rejected serving gate).
const LIVE_ROW = `skipped = 0
           AND error IS NULL
           AND content IS NOT NULL AND content != ''
           AND topic IS NOT NULL AND category IS NOT NULL
           AND COALESCE(archived, 0) = 0`;

// Re-export for callers outside db.ts (reconcile) that need the same path → id
// mapping cost.log uses, so the collateral-count join lines up.
export { deriveSessionId };

// Slug logic lives in pipeline/slug.ts (dependency-free, cycle-safe) — the
// old local kebabLite copy drifted from the writer's makeSlug (no 50-char
// truncation, no note- fallback) and made long-titled notes invisible to
// embedding search.
