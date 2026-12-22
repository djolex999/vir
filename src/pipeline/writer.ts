import chalk from "chalk";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Config } from "../config.js";
import { ruleText } from "../connect/text.js";
import { bridgesIn, setConnections, stripConnections } from "../ingest/connections.js";
import { cosineSimilarity } from "../search/embedder.js";
import {
  embedNoteWithProvider,
  resolveEmbeddingProvider,
  type EmbeddingProvider,
} from "../search/provider.js";
import { thresholdsFor } from "../search/thresholds.js";
import type { DistilledRow, EmbeddingRow, StateDb } from "../state/db.js";
import type { Category, DistilledNote, ParsedSession } from "./types.js";
import type { ParsedArticle } from "./articleReader.js";
import {
  ARTICLES_SUBDIR,
  articleRelPath,
  buildArticleFrontmatter,
  type DistilledArticle,
} from "./articleDistiller.js";
import type { ParsedPdf } from "./pdfReader.js";
import {
  PDFS_SUBDIR,
  buildPdfFrontmatter,
  pdfRelPath,
  type DistilledPdf,
} from "./pdfDistiller.js";
import {
  TOPICS_SUBDIR,
  buildComposeFrontmatter,
  composeRelPath,
  type ComposedTopic,
} from "./composer.js";
import { kebab, makeSlug, sessionSuffix } from "./slug.js";

import { REJECTED_DIR } from "./vaultDirs.js";
import type { EmbeddingTextSource } from "./embeddingSweep.js";

export { REJECTED_DIR };

export const CATEGORY_DIR: Record<Category, string> = {
  pattern: "patterns",
  gotcha: "gotchas",
  decision: "decisions",
  tool: "tools",
};

// Drop the index.md row pointing at a path that no longer exists. Rows are
// matched on the wikilink target, which is unique per note. `root` is the vir
// output dir; `relPath` is relative to it.
export function dropIndexRow(root: string, relPath: string): void {
  const p = join(root, "index.md");
  if (!existsSync(p)) return;
  const marker = `[[${relPath.replace(/\.md$/, "")}|`;
  const current = readFileSync(p, "utf8");
  if (!current.includes(marker)) return;
  writeFileSync(
    p,
    current
      .split("\n")
      .filter((line) => !line.includes(marker))
      .join("\n"),
  );
}

export class VaultWriter {
  private root: string;
  private db: StateDb | null;
  private embeddingChoice: Config["embeddingProvider"];
  private topicsDir: string;
  // Count of notes whose write-time embedding was skipped because Ollama was
  // down. run.ts reads this to emit one traceable daemon.log line — a silent
  // no-op is what turned a transient outage into a permanent retrieval blind
  // spot; the self-heal sweep back-fills them next run.
  embedSkipped = 0;

  // Tests only. Related links come from embedding neighbors (0.12.0), so a
  // writer with no provider emits none — which made the link tests assert
  // whatever happened to be installed on the machine rather than the contract.
  // Production callers pass nothing and keep resolveEmbeddingProvider.
  constructor(
    cfg: Config,
    db: StateDb | null = null,
    providerOverride?: EmbeddingProvider,
  ) {
    this.root = join(cfg.vaultPath, cfg.outputDir);
    this.db = db;
    this.embeddingChoice = cfg.embeddingProvider;
    if (providerOverride) this.providerPromise = Promise.resolve(providerOverride);
    this.topicsDir = cfg.topicsDir ?? TOPICS_SUBDIR;
    for (const sub of [
      ...Object.values(CATEGORY_DIR),
      ARTICLES_SUBDIR,
      PDFS_SUBDIR,
      this.topicsDir,
    ]) {
      const p = join(this.root, sub);
      if (!existsSync(p)) mkdirSync(p, { recursive: true });
    }
    this.ensureIndex();
    this.ensureLog();
  }

  async write(
    session: ParsedSession,
    note: DistilledNote,
    mode: "append" | "rewrite" = "append",
  ): Promise<string[]> {
    const { classification, markdown } = note;
    const slug = makeSlug(classification.topic, session.sessionId);
    const subDir = CATEGORY_DIR[classification.category];
    const relPath = join(subDir, `${slug}.md`);
    const fullPath = join(this.root, relPath);

    // The path above is derived from the CURRENT topic, but the distiller
    // retitles between runs on purpose (0.9.1) — so it can't be used to find
    // the note this one replaces. Resolve by session id instead.
    const prior = this.locateBySession(session.sessionId);

    // `vir review` rejects by MOVING the note into `.rejected/`. Rejection is
    // sticky: leave the file where the user put it, and skip the embedding and
    // index/log work entirely.
    if (prior !== null && dirname(prior) === join(this.root, REJECTED_DIR)) {
      return [prior];
    }

    // Read carried-over state from where the note actually is, not from where
    // this run's title says it would go.
    const priorPath = prior ?? fullPath;

    // themes is a fresh classify signal but isn't a DB column, so a rewrite-only
    // pass carries none — fall back to the existing note's themes block then,
    // exactly like the review fields. A fresh distill (or --full) re-emits them.
    const themesLines =
      classification.themes.length > 0
        ? renderThemesLines(classification.themes)
        : this.preservedListBlock(priorPath, "themes");
    // Same for branches: a rewrite-only pass has no transcript to read them from.
    const branchesLines =
      session.branches.length > 0
        ? renderListLines("branches", session.branches)
        : this.preservedListBlock(priorPath, "branches");
    // And models: only a fresh parse knows them.
    const modelsLines =
      session.models && session.models.length > 0
        ? renderListLines("models", session.models)
        : this.preservedListBlock(priorPath, "models");

    // Obsidian resolves [[bare-kebab-topic]] (what wikilinkRelated emits in
    // OTHER notes' Related sections) to this note only via an alias — the
    // filename carries a -<8hex> suffix the link text can't know.
    const alias = kebab(classification.topic);
    const frontmatter = [
      "---",
      `topic: "${classification.topic.replace(/"/g, '\\"')}"`,
      ...(alias.length > 0 ? ["aliases:", `  - "${alias}"`] : []),
      `category: ${classification.category}`,
      `project: "${classification.project.replace(/"/g, '\\"')}"`,
      `session_id: ${session.sessionId}`,
      `date: ${session.startedAt ?? new Date().toISOString()}`,
      `confidence: ${classification.confidence}`,
      // JSON string escaping is valid YAML double-quoted: a model-written
      // backslash or quote can't break out of the scalar.
      ...(note.lesson ? [`lesson: ${JSON.stringify(ruleText(note.lesson))}`] : []),
      ...themesLines,
      ...branchesLines,
      ...modelsLines,
      // A user's review verdict (set by `vir review`) lives in frontmatter, not
      // SQLite — so any rewrite of the file (rewrite-only OR a --full re-distill
      // that re-emits an existing note) would clobber it. Carry it over verbatim.
      ...this.preservedReviewFields(priorPath),
      "---",
      "",
    ].join("\n");

    const projectSlug = kebab(classification.project);
    const categorySlug = classification.category;
    const wikilinkHeader =
      `Project: [[${projectSlug}]]\n` +
      `Category: [[${categorySlug}]]\n\n`;

    // The LLM's Related bullets name topics it can't see (1/2261 resolved on a
    // real vault) — they are discarded and rebuilt from embedding neighbors.
    // Embed BEFORE composing Related: the vector must not depend on the links
    // it selects, and the embedded text keeps the title (frontmatter) so
    // retrieval ranking still weights it.
    const strippedBody = stripRelatedSection(markdown);
    const vec = await this.computeNoteEmbedding(
      frontmatter + wikilinkHeader + strippedBody,
    );
    const provider = vec ? await this.provider() : null;
    const related =
      vec && provider
        ? this.neighborLinks(vec, session.sessionId, provider.modelName)
        : [];
    // With no vector there are ZERO neighbours to compute — which renders
    // identically to "this note has no relatives". Emitting that would wipe the
    // Related section of every note in the vault in a single `--rewrite-only`
    // pass with Ollama down, silently. The existing section is the better
    // answer until a provider can produce a new one.
    const body =
      vec && provider
        ? strippedBody + renderRelatedSection(related)
        : strippedBody + this.preservedRelatedSection(priorPath);

    // `vir dedupe` appends this section to the file only; it is not in stored
    // content, and `vir prune` keeps merge winners by finding it on disk.
    const finalContent =
      frontmatter +
      wikilinkHeader +
      body +
      this.preservedArchivedSection(priorPath) +
      "\n";
    writeFileSync(fullPath, finalContent);

    // A retitle or recategorisation lands the note on a new path. Retire the
    // old file and its index row rather than leaving a stale duplicate behind
    // — append mode never regenerates index.md, so a dropped row must be
    // dropped explicitly.
    if (prior !== null && prior !== fullPath) {
      rmSync(prior, { force: true });
      this.dropIndexRow(relative(this.root, prior));
    }
    this.noteIndex?.set(sessionSuffix(session.sessionId), fullPath);

    if (vec && provider && this.db) {
      const db = this.db;
      const provenance = provider.provenance();
      this.storeOrDefer(() =>
        db.storeEmbedding(session.sessionId, vec, provenance),
      );
      console.log(
        chalk.dim(`  embedded ${note.classification.topic} (${vec.length}d)`),
      );
    }
    // Rewrite mode re-renders existing notes from stored content; the index is
    // rebuilt wholesale via regenerateIndex() afterward and log.md is left
    // untouched, so appending per-note here would duplicate every row.
    if (mode === "append") {
      this.appendIndex({
        date: (session.startedAt ?? new Date().toISOString()).slice(0, 10),
        topic: classification.topic,
        category: classification.category,
        project: classification.project,
        relPath,
      });
      this.appendLog({
        ts: new Date().toISOString().slice(0, 16).replace("T", " "),
        category: classification.category,
        topic: classification.topic,
        project: classification.project,
      });
    }
    return [fullPath];
  }

  // Re-render a session note from its stored DB row. Shared by
  // `vir run --rewrite-only` and `vir dedupe`'s merge path.
  rewriteRow(row: DistilledRow): Promise<string[]> {
    const parsed: ParsedSession = {
      path: row.path,
      hash: "",
      sessionId: row.sessionId,
      projectSlug: row.project,
      startedAt: row.startedAt,
      endedAt: null,
      lineCount: 0,
      toolCallCount: 0,
      filesTouched: [],
      assistantText: "",
      userText: "",
      rawSummary: "",
      transcriptText: "",
      isSidechain: false,
      entrypoint: null,
      // No transcript here; write() carries the note's existing block over.
      branches: [],
    };
    const note: DistilledNote = {
      classification: {
        category: row.category,
        topic: row.topic,
        project: row.project,
        confidence: row.confidence,
        // themes isn't a DB column — a rewrite-only pass carries none, so
        // write() preserves the existing note's themes block from its
        // frontmatter (like the review fields). A --full re-distill re-emits
        // fresh themes.
        themes: [],
      },
      markdown: row.content,
      lesson: row.lesson,
    };
    return this.write(parsed, note, "rewrite");
  }

  // Write a distilled web article into articles/<slug>.md. Parallel to write()
  // but uses the article taxonomy + frontmatter, and always preserves the
  // source URL as a clickable backlink. Returns the note's absolute path.
  async writeArticle(
    article: ParsedArticle,
    distilled: DistilledArticle,
    mode: "append" | "rewrite" = "append",
  ): Promise<string> {
    const relPath = articleRelPath(article);
    const fullPath = join(this.root, relPath);

    const frontmatter = buildArticleFrontmatter(article, distilled);
    const sourceLine = article.url
      ? `Source: [${article.title.replace(/[[\]]/g, "")}](${article.url})\n`
      : "";
    const header =
      sourceLine + `Category: [[${distilled.classification.category}]]\n\n`;
    const body = wikilinkRelated(distilled.markdown);

    const finalContent = frontmatter + header + body + "\n";
    writeFileSync(fullPath, finalContent);
    await this.maybeEmbedArticle(article, finalContent);

    const indexProject = article.author ?? "web";
    if (mode === "append") {
      this.appendIndex({
        date: (article.publishedAt ?? new Date().toISOString()).slice(0, 10),
        topic: article.title,
        category: distilled.classification.category,
        project: indexProject,
        relPath,
      });
      this.appendLog({
        ts: new Date().toISOString().slice(0, 16).replace("T", " "),
        category: distilled.classification.category,
        topic: article.title,
        project: indexProject,
      });
    }
    return fullPath;
  }

  // Best-effort article embedding — mirrors maybeEmbed() but keyed by the
  // article's source path in the articles table. Failure never fails a write.
  private async maybeEmbedArticle(
    article: ParsedArticle,
    fileContent: string,
  ): Promise<void> {
    if (!this.db) return;
    try {
      const provider = await this.provider();
      if (!provider) return;
      const vec = await embedNoteWithProvider(provider, fileContent);
      if (!vec) return;
      const db = this.db;
      const provenance = provider.provenance();
      this.storeOrDefer(() =>
        db.storeArticleEmbedding(article.filePath, vec, provenance),
      );
    } catch {
      // never crash the writer on embedding failure
    }
  }

  // Write a distilled PDF note into pdfs/<slug>.md. Parallel to writeArticle()
  // but uses the PDF frontmatter; the source is a local file path (no URL).
  async writePdf(
    parsed: ParsedPdf,
    distilled: DistilledPdf,
    mode: "append" | "rewrite" = "append",
  ): Promise<string> {
    const relPath = pdfRelPath(parsed);
    const fullPath = join(this.root, relPath);

    const frontmatter = buildPdfFrontmatter(parsed, distilled);
    const header = `Category: [[${distilled.classification.category}]]\n\n`;
    const body = wikilinkRelated(distilled.markdown);

    const finalContent = frontmatter + header + body + "\n";
    writeFileSync(fullPath, finalContent);
    await this.maybeEmbedPdf(parsed, finalContent);

    if (mode === "append") {
      this.appendIndex({
        date: new Date().toISOString().slice(0, 10),
        topic: parsed.title,
        category: distilled.classification.category,
        project: "pdf",
        relPath,
      });
      this.appendLog({
        ts: new Date().toISOString().slice(0, 16).replace("T", " "),
        category: distilled.classification.category,
        topic: parsed.title,
        project: "pdf",
      });
    }
    return fullPath;
  }

  // Best-effort PDF embedding — mirrors maybeEmbedArticle but keyed by the PDF's
  // source path in the pdfs table. Failure never fails a write.
  private async maybeEmbedPdf(
    parsed: ParsedPdf,
    fileContent: string,
  ): Promise<void> {
    if (!this.db) return;
    try {
      const provider = await this.provider();
      if (!provider) return;
      const vec = await embedNoteWithProvider(provider, fileContent);
      if (!vec) return;
      const db = this.db;
      const provenance = provider.provenance();
      this.storeOrDefer(() =>
        db.storePdfEmbedding(parsed.filePath, vec, provenance),
      );
    } catch {
      // never crash the writer on embedding failure
    }
  }

  // Write a note handed over by `vir ingest` into meetings/<slug>.md. The
  // content is built by the caller (ingest/muninn.ts); no LLM is involved.
  // `isNew` adds the index/log rows once, so re-ingesting never duplicates them.
  writeMeeting(
    relPath: string,
    content: string,
    entry: {
      isNew: boolean;
      title: string;
      kind: string;
      project: string | null;
      date: string | null;
      fallbackProject: "capture" | "meeting";
    },
  ): string {
    const fullPath = join(this.root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    const note = { content, source: entry.fallbackProject, project: entry.project };
    const bridges = bridgesIn(readIfExists(fullPath) ?? "", content);
    writeFileSync(fullPath, setConnections(content, note, bridges));
    if (entry.isNew) {
      this.appendIndex({
        date: (entry.date ?? new Date().toISOString()).slice(0, 10),
        topic: entry.title,
        category: entry.kind,
        project: entry.project ?? entry.fallbackProject,
        relPath,
      });
      this.appendLog({
        ts: new Date().toISOString().slice(0, 16).replace("T", " "),
        category: entry.kind,
        topic: entry.title,
        project: entry.project ?? entry.fallbackProject,
      });
    }
    return fullPath;
  }

  // Undo writeMeeting: the note file and its index line. log.md is a history and
  // keeps its entry. A file already deleted by hand is fine.
  removeIngested(relPath: string): void {
    rmSync(join(this.root, relPath), { force: true });
    dropIndexRow(this.root, relPath);
  }

  // Embed an ingested note now, after its row is recorded (so the store always
  // finds the row). Best-effort like every write-time embed: a miss leaves the
  // vector NULL and the end-of-run sweep or `vir embed` fills it later.
  async embedMeeting(
    id: string,
    content: string,
  ): Promise<"embedded" | "no-provider" | "failed"> {
    if (!this.db) return "failed";
    try {
      const provider = await this.provider();
      if (!provider) return "no-provider";
      const vec = await embedNoteWithProvider(provider, content);
      if (!vec) return "failed";
      return this.db.storeMeetingEmbedding(id, vec, provider.provenance())
        ? "embedded"
        : "failed";
    } catch {
      return "failed";
    }
  }

  // Write a synthesized topic page into topics/<slug>.md. Parallel to write()/
  // writeArticle() but uses the topic frontmatter and a deterministic Sources
  // section built from the real source slugs (so every wikilink resolves and
  // backlinks the topic into each source's graph). Idempotent: re-composing the
  // same slug overwrites the body; created/updated come from the caller, which
  // preserves the original created date via the topics table.
  async writeTopic(
    topic: ComposedTopic,
    mode: "append" | "rewrite" = "append",
  ): Promise<string> {
    const relPath = composeRelPath(topic.slug, this.topicsDir);
    const fullPath = join(this.root, relPath);

    const frontmatter = buildComposeFrontmatter({
      title: topic.title,
      topicQuery: topic.topicQuery,
      sources: topic.sources,
      confidence: topic.confidence,
      model: topic.model,
      created: topic.createdAt.slice(0, 10),
      updated: topic.updatedAt.slice(0, 10),
    });

    const sourcesSection =
      topic.sources.length > 0
        ? "\n## Sources\n\n" +
          topic.sources.map((s) => `- [[${s.slug}]]`).join("\n") +
          "\n"
        : "";
    const body = wikilinkRelated(topic.content);
    const finalContent =
      `${frontmatter}# ${topic.title}\n\n${body}\n${sourcesSection}`;

    writeFileSync(fullPath, finalContent);
    await this.maybeEmbedTopic(topic.slug, finalContent);

    if (mode === "append") {
      this.appendIndex({
        date: topic.updatedAt.slice(0, 10),
        topic: topic.title,
        category: "topic",
        project: "topics",
        relPath,
      });
      this.appendLog({
        ts: new Date().toISOString().slice(0, 16).replace("T", " "),
        category: "topic",
        topic: topic.title,
        project: "topics",
      });
    }
    return fullPath;
  }

  // Best-effort topic embedding, keyed by the topic id (slug) in the topics
  // table. Stored for future topic-aware retrieval; failure never fails a write.
  private async maybeEmbedTopic(
    id: string,
    fileContent: string,
  ): Promise<void> {
    if (!this.db) return;
    try {
      const provider = await this.provider();
      if (!provider) return;
      const vec = await embedNoteWithProvider(provider, fileContent);
      if (!vec) return;
      const db = this.db;
      const provenance = provider.provenance();
      this.storeOrDefer(() => db.storeTopicEmbedding(id, vec, provenance));
    } catch {
      // never crash the writer on embedding failure
    }
  }

  // Rebuild index.md from scratch off the distilled rows in SQLite, sorted by
  // date descending. Used by the --rewrite-only run so re-rendering notes never
  // appends duplicate index rows. Never touches log.md. No-op without a db.
  regenerateIndex(): void {
    if (!this.db) return;
    type Entry = {
      date: string;
      topic: string;
      category: string;
      project: string;
      link: string;
    };
    const entries: Entry[] = [];
    for (const r of this.db.listDistilled()) {
      const relPath = join(
        CATEGORY_DIR[r.category],
        `${makeSlug(r.topic, r.sessionId)}.md`,
      );
      entries.push({
        date: (r.startedAt ?? "").slice(0, 10),
        topic: r.topic,
        category: r.category,
        project: r.project,
        link: `[[${relPath.replace(/\.md$/, "")}|${r.topic}]]`,
      });
    }
    for (const a of this.db.listArticles()) {
      if (!a.notePath) continue;
      const rel = relative(this.root, a.notePath).replace(/\.md$/, "");
      entries.push({
        date: (a.published ?? a.distilledAt ?? "").slice(0, 10),
        topic: a.title,
        category: a.category,
        project: a.author ?? "web",
        link: `[[${rel}|${a.title}]]`,
      });
    }
    for (const t of this.db.listTopics()) {
      const rel = composeRelPath(t.id, this.topicsDir).replace(/\.md$/, "");
      entries.push({
        date: (t.updatedAt ?? t.createdAt ?? "").slice(0, 10),
        topic: t.title,
        category: "topic",
        project: "topics",
        link: `[[${rel}|${t.title}]]`,
      });
    }
    // Notes handed over by `vir ingest`, labelled as writeMeeting labels them.
    for (const m of this.db.listMeetings()) {
      const rel = relative(this.root, m.notePath).replace(/\.md$/, "");
      entries.push({
        date: (m.date ?? m.ingestedAt).slice(0, 10),
        topic: m.title,
        category: m.kind ?? "meeting",
        project: m.project ?? (m.source === "capture" ? "capture" : "meeting"),
        link: `[[${rel}|${m.title}]]`,
      });
    }
    entries.sort((x, y) => y.date.localeCompare(x.date));
    const header =
      "# vir — Distilled Knowledge\n\n" +
      "| Date | Topic | Category | Project | Link |\n" +
      "|------|-------|----------|---------|------|\n";
    const body = entries
      .map(
        (e) =>
          `| ${e.date} | ${e.topic} | ${e.category} | ${e.project} | ${e.link} |`,
      )
      .join("\n");
    writeFileSync(
      join(this.root, "index.md"),
      body.length > 0 ? `${header}${body}\n` : header,
    );
  }

  // Read back any review verdict already stamped on an existing note so a
  // rewrite preserves it. Returns the raw frontmatter lines (e.g.
  // `verified: true`) in stable order; [] for a brand-new note or no fields.
  // A note's filename is `<kebab-topic>-<8-char session>.md`, so the only
  // stable part is the suffix — the topic half is whatever the distiller chose
  // that run. Built once per writer and kept current as notes are written; a
  // full rescan per note would be O(n^2) over a vault with thousands of them.
  private noteIndex: Map<string, string> | null = null;

  private buildNoteIndex(): Map<string, string> {
    const idx = new Map<string, string>();
    // `.rejected/` is scanned last so it wins: a rejection is the authoritative
    // location for its session, even if a stale category copy exists.
    for (const sub of [...Object.values(CATEGORY_DIR), REJECTED_DIR]) {
      const dir = join(this.root, sub);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".md")) continue;
        const suffix = name.slice(0, -".md".length).split("-").pop();
        if (suffix !== undefined && suffix.length > 0) {
          idx.set(suffix, join(dir, name));
        }
      }
    }
    return idx;
  }

  // Confirm a suffix match really is this session. makeSlug truncates the id to
  // 8 chars, so two sessions can collide — and since a match here authorises
  // deleting the old file, the suffix is only an index hint. The full id in
  // frontmatter is the authority.
  private belongsToSession(notePath: string, sessionId: string): boolean {
    try {
      const m = readFileSync(notePath, "utf8").match(/^session_id:\s*(.+)$/m);
      return m?.[1]?.trim() === sessionId;
    } catch {
      return false;
    }
  }

  // A new note's row is recorded by the caller AFTER the write returns, so a
  // write-time store can match no row. Such a store is kept and replayed by
  // flushPendingEmbeddings() once the caller has recorded the row; without it
  // every new item was embedded again by the sweep, from different text.
  private pendingEmbeddings: Array<() => boolean> = [];

  private storeOrDefer(store: () => boolean): void {
    try {
      if (!store()) this.pendingEmbeddings.push(store);
    } catch {
      // never crash the writer on embedding failure
    }
  }

  // Call after recording the row(s) for notes this writer just wrote. Stores
  // that still match no row stay pending (best-effort, as before).
  flushPendingEmbeddings(): void {
    this.pendingEmbeddings = this.pendingEmbeddings.filter((store) => {
      try {
        return !store();
      } catch {
        return false;
      }
    });
  }

  // The text a note's vector is built from, read back from the note file, for
  // the self-heal sweep and `vir embed`. Session notes embed frontmatter +
  // header + body without the generated Related and Archived sections (see
  // write()); ingested notes embed without their Connections block; articles,
  // PDFs and topics embed the whole file.
  readonly embeddingText: EmbeddingTextSource = {
    session: (sessionId) => {
      const path = this.locateBySession(sessionId);
      if (path === null || dirname(path) === join(this.root, REJECTED_DIR)) {
        return null;
      }
      const content = readIfExists(path);
      return content === null
        ? null
        : stripRelatedSection(stripArchivedSection(content));
    },
    file: (notePath) => {
      const content = readIfExists(notePath);
      return content === null ? null : stripConnections(content);
    },
    topic: (id) =>
      readIfExists(join(this.root, composeRelPath(id, this.topicsDir))),
  };

  private locateBySession(sessionId: string): string | null {
    this.noteIndex ??= this.buildNoteIndex();
    const suffix = sessionSuffix(sessionId);
    const hit = this.noteIndex.get(suffix);
    if (hit !== undefined && existsSync(hit)) {
      return this.belongsToSession(hit, sessionId) ? hit : null;
    }
    if (hit === undefined) return null;
    // The cached path is gone: `vir review` moves notes into `.rejected/`
    // between runs, so an entry recorded earlier can point nowhere. Rebuild
    // once and retry — but only on a stale hit, never on a miss, or every
    // genuinely-new note in a batch would trigger a full rescan.
    this.noteIndex = this.buildNoteIndex();
    const rebuilt = this.noteIndex.get(suffix);
    if (rebuilt === undefined) return null;
    return this.belongsToSession(rebuilt, sessionId) ? rebuilt : null;
  }

  private dropIndexRow(relPath: string): void {
    dropIndexRow(this.root, relPath);
  }

  // The existing note's Related block, verbatim, for a rewrite that could not
  // embed. Mirrors preservedListBlock: carry forward what this pass cannot
  // regenerate rather than emitting an empty section that reads as a fact.
  private preservedRelatedSection(fullPath: string): string {
    if (!existsSync(fullPath)) return "";
    let content: string;
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      return "";
    }
    const lines = content.split("\n");
    const start = lines.findIndex((l) => /^##\s+related\b/i.test(l));
    if (start === -1) return "";
    const out: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (/^#{1,6}\s+/.test(line)) break;
      out.push(line);
    }
    const bulletsEnd = out.reduce(
      (last, line, i) => (line.trim().length > 0 ? i : last),
      -1,
    );
    if (bulletsEnd === -1) return "";
    return `\n\n## Related\n\n${out.slice(0, bulletsEnd + 1).join("\n").trim()}`;
  }

  // The existing note's `## Archived Duplicates` block, verbatim. Heading and
  // bullets stay adjacent: merger.ts appends to the block with that shape.
  private preservedArchivedSection(fullPath: string): string {
    if (!existsSync(fullPath)) return "";
    let content: string;
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      return "";
    }
    const lines = content.split("\n");
    const start = lines.findIndex((l) => /^##\s+archived duplicates\b/i.test(l));
    if (start === -1) return "";
    const out: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (/^#{1,6}\s+/.test(line)) break;
      if (line.trim().length > 0) out.push(line);
    }
    if (out.length === 0) return "";
    return `\n\n## Archived Duplicates\n${out.join("\n")}`;
  }

  private preservedReviewFields(fullPath: string): string[] {
    if (!existsSync(fullPath)) return [];
    let content: string;
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      return [];
    }
    const m = content.match(/^---\n([\s\S]*?)\n---/);
    if (!m?.[1]) return [];
    const keep = ["verified", "reviewed_at", "rejected_at"];
    const found = new Map<string, string>();
    for (const line of m[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      if (keep.includes(key) && !found.has(key)) found.set(key, line.trim());
    }
    return keep.filter((k) => found.has(k)).map((k) => found.get(k)!);
  }

  // Read back a multi-line YAML list (`themes:`, `branches:`) from an existing
  // note so a rewrite-only pass, which has neither (they are not DB columns),
  // preserves it instead of dropping it. Returns the `key:` line plus its
  // indented `- ` items in order; [] when the note has no such block. The
  // single-line preservedReviewFields can't handle a YAML list, hence the
  // separate walker.
  private preservedListBlock(fullPath: string, key: string): string[] {
    if (!existsSync(fullPath)) return [];
    let content: string;
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      return [];
    }
    const m = content.match(/^---\n([\s\S]*?)\n---/);
    if (!m?.[1]) return [];
    const out: string[] = [];
    let inList = false;
    for (const line of m[1].split("\n")) {
      if (!inList) {
        if (line.trimEnd() === `${key}:`) {
          inList = true;
          out.push(`${key}:`);
        }
        continue;
      }
      // Collect indented list items; the first non-item line ends the block.
      if (/^\s+-\s/.test(line)) out.push(line);
      else break;
    }
    // A bare `key:` with no items isn't worth re-emitting.
    return out.length > 1 ? out : [];
  }

  // Best-effort: embed the freshly-written note via Ollama and store the
  // vector. Any failure (Ollama down, timeout, model missing) is swallowed —
  // an embedding miss must never fail a write.
  // Best-effort note embedding, computed up front so write() can pick
  // Related neighbors from it before composing the body. Storage happens in
  // write() after the file lands.
  // The provider is resolved once per writer instance (configured > Ollama
  // detected > local installed > none) and reused for every embed + provenance
  // stamp, so a note can never carry a vector from one model and the label of
  // another.
  private providerPromise: Promise<EmbeddingProvider | null> | null = null;
  private provider(): Promise<EmbeddingProvider | null> {
    this.providerPromise ??= resolveEmbeddingProvider(this.embeddingChoice);
    return this.providerPromise;
  }

  private async computeNoteEmbedding(text: string): Promise<number[] | null> {
    if (!this.db) return null;
    try {
      const provider = await this.provider();
      if (!provider) {
        // Traceable, not loud — run.ts logs the aggregate once after the loop.
        // The self-heal sweep back-fills this note on a later run.
        this.embedSkipped += 1;
        return null;
      }
      return await embedNoteWithProvider(provider, text);
    } catch {
      // never crash the writer on embedding failure
      return null;
    }
  }

  // Top-K nearest EXISTING session notes by cosine similarity — the Related
  // section links only to files that are actually on disk, never to
  // LLM-guessed topics.
  private neighborLinks(
    vec: number[],
    selfSessionId: string,
    model: string,
    k: number = RELATED_K,
    rows?: EmbeddingRow[],
  ): RelatedLink[] {
    if (!this.db) return [];
    const relatedMinSim = thresholdsFor(model).relatedMinSim;
    try {
      return (rows ?? this.db.getEmbeddings(this.root))
        .filter(
          (r) =>
            r.sessionId !== selfSessionId &&
            // Cross-model cosine is meaningless — only neighbors embedded by
            // the same model as `vec` are candidates.
            r.embeddingModel === model,
        )
        .map((r) => ({ r, sim: cosineSimilarity(vec, r.embedding) }))
        .filter((x) => x.sim >= relatedMinSim && existsSync(x.r.filePath))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, k)
        .map((x) => ({
          slug: makeSlug(x.r.topic, x.r.sessionId),
          topic: x.r.topic,
        }));
    } catch {
      return [];
    }
  }

  // Nearest existing notes to a stored note, from its stored embedding (no
  // re-embed, no provider call), best first. For repairing a Related list in
  // place: `vir lint --links --fix` keeps the live links and fills the slots
  // dead ones leave. null when the note has no stored vector.
  private embeddingCache: EmbeddingRow[] | null = null;
  storedNeighbors(sessionId: string, k: number): RelatedLink[] | null {
    if (!this.db) return null;
    this.embeddingCache ??= this.db.getEmbeddings(this.root);
    const self = this.embeddingCache.find((r) => r.sessionId === sessionId);
    if (self === undefined) return null;
    return this.neighborLinks(self.embedding, sessionId, self.embeddingModel, k, this.embeddingCache);
  }

  get rootDir(): string {
    return this.root;
  }

  private ensureIndex(): void {
    const p = join(this.root, "index.md");
    if (!existsSync(p)) {
      writeFileSync(
        p,
        "# vir — Distilled Knowledge\n\n| Date | Topic | Category | Project | Link |\n|------|-------|----------|---------|------|\n",
      );
    }
  }

  private ensureLog(): void {
    const p = join(this.root, "log.md");
    if (!existsSync(p)) {
      writeFileSync(p, "# vir — Run Log\n\n");
    }
  }

  private appendIndex(row: {
    date: string;
    topic: string;
    category: string;
    project: string;
    relPath: string;
  }): void {
    const p = join(this.root, "index.md");
    const link = `[[${row.relPath.replace(/\.md$/, "")}|${row.topic}]]`;
    const line = `| ${row.date} | ${row.topic} | ${row.category} | ${row.project} | ${link} |\n`;
    const current = readFileSync(p, "utf8");
    // Insert after the table header (first occurrence of '|------')
    const headerIdx = current.indexOf("|------");
    if (headerIdx === -1) {
      appendFileSync(p, line);
      return;
    }
    const newlineAfter = current.indexOf("\n", headerIdx);
    const updated =
      current.slice(0, newlineAfter + 1) + line + current.slice(newlineAfter + 1);
    writeFileSync(p, updated);
  }

  private appendLog(entry: {
    ts: string;
    category: string;
    topic: string;
    project: string;
  }): void {
    const p = join(this.root, "log.md");
    appendFileSync(
      p,
      `## [${entry.ts}] ${entry.category} | ${entry.topic} | ${entry.project}\n\n`,
    );
  }

  noteCount(): number {
    let n = 0;
    for (const sub of [
      ...Object.values(CATEGORY_DIR),
      ARTICLES_SUBDIR,
      PDFS_SUBDIR,
    ]) {
      const dir = join(this.root, sub);
      if (!existsSync(dir)) continue;
      try {
        n += readdirSync(dir).filter((f) => f.endsWith(".md")).length;
      } catch {
        // ignore
      }
    }
    return n;
  }
}

// Definitions live in slug.ts (dependency-free, so db.ts/merger/linter can
// share them without import cycles); re-exported here for existing importers.
export { kebab, makeSlug } from "./slug.js";

// Render a non-empty themes list as YAML frontmatter lines: a `themes:` key
// then one quoted `- ` item per theme (quoted + escaped like topic/project, so
// a colon or quote in a theme label can't corrupt the block). Caller guarantees
// non-empty; an empty list omits the key entirely.
export function renderListLines(key: string, items: string[]): string[] {
  return [`${key}:`, ...items.map((t) => `  - "${t.replace(/"/g, '\\"')}"`)];
}

export function renderThemesLines(themes: string[]): string[] {
  return renderListLines("themes", themes);
}

const RELATED_K = 5;
// The cosine floor is per-model (nomic ≥0.6; bge runs hotter) — resolved from
// thresholds.ts at use time, never a shared constant.

export interface RelatedLink {
  slug: string;
  topic: string;
}

// Drops the LLM's `## Related` section (heading + its bullets, up to the
// next heading or EOF). Session notes rebuild Related from embedding
// neighbors; legacy stored content still carries the old section, so the
// rewrite path must strip it too.
function readIfExists(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

// Drops the `## Archived Duplicates` block that `vir dedupe` appends to the
// file only; it is never part of a note's embedded text.
export function stripArchivedSection(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inArchived = false;
  for (const line of lines) {
    if (/^##\s+archived duplicates\b/i.test(line)) {
      inArchived = true;
      continue;
    }
    if (inArchived && /^#{1,6}\s+/.test(line)) inArchived = false;
    if (!inArchived) out.push(line);
  }
  return out.join("\n");
}

export function stripRelatedSection(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inRelated = false;
  for (const line of lines) {
    if (/^##\s+related\b/i.test(line)) {
      inRelated = true;
      continue;
    }
    if (inRelated && /^#{1,6}\s+/.test(line)) inRelated = false;
    if (!inRelated) out.push(line);
  }
  return out.join("\n").replace(/\n+$/, "");
}

// Renders neighbor links as the note's Related section — id-suffixed targets
// (always resolvable) with the human topic as the display alias.
export function renderRelatedSection(links: RelatedLink[]): string {
  if (links.length === 0) return "";
  return (
    "\n\n## Related\n\n" +
    links.map((l) => `- [[${l.slug}|${l.topic}]]`).join("\n")
  );
}

// Rewrites the bullet list under a `## Related` heading so each item
// becomes an Obsidian wikilink to a kebab-cased slug of the item's text.
// Still used by the article/PDF/topic writers; session notes now build
// Related from embedding neighbors instead.
export function wikilinkRelated(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inRelated = false;

  for (const line of lines) {
    if (/^##\s+related\b/i.test(line)) {
      inRelated = true;
      out.push(line);
      continue;
    }
    if (inRelated && /^#{1,6}\s+/.test(line)) {
      inRelated = false;
      out.push(line);
      continue;
    }
    if (inRelated) {
      const bullet = line.match(/^(\s*[-*]\s+)(.*)$/);
      if (bullet) {
        const prefix = bullet[1] ?? "- ";
        const text = (bullet[2] ?? "").trim();
        if (text.length === 0) {
          out.push(line);
        } else if (/^\[\[.+\]\]$/.test(text)) {
          // already a wikilink — leave it
          out.push(line);
        } else {
          const slug = kebab(stripWikilink(text));
          out.push(`${prefix}[[${slug}]]`);
        }
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

function stripWikilink(s: string): string {
  // If the model already partially wrapped it like "[[Something]]" or
  // "[Something](url)", reduce to the inner text before kebab-casing.
  const wiki = s.match(/^\[\[(.+?)\]\]$/);
  if (wiki) return wiki[1] ?? s;
  const md = s.match(/^\[(.+?)\]\(.+\)$/);
  if (md) return md[1] ?? s;
  return s;
}
