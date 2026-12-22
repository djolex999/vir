import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../config.js";
import { buildQueryResults } from "../output/json.js";
import { hitMeta } from "../mcp/server.js";
import { sweepEmbeddings } from "../pipeline/embeddingSweep.js";
import { VaultWriter } from "../pipeline/writer.js";
import type { EmbeddingProvider } from "../search/provider.js";
import { searchWithOutcome } from "../search/retriever.js";
import { StateDb } from "../state/db.js";
import { linkGalaxies } from "../ingest/connections.js";
import { ingestCommand, ingestNote, removeNote } from "./ingest.js";

// `vir ingest` against a real SQLite file and a temp vault: the properties
// Muninn depends on (re-ingest and rename keep one note; the transcript stays
// out; the note is findable) are about state, so they are tested on state.

const FIXTURE = join(import.meta.dirname, "..", "ingest", "fixtures", "muninn-meeting.md");

function makeCfg(vaultPath: string): Config {
  return {
    vaultPath,
    outputDir: "vir",
    topicsDir: "topics",
    claudeProjectsDir: "/tmp/claude-projects",
    cadenceHours: 3,
    provider: "anthropic",
    connectMaxCandidates: 10,
    anthropicApiKey: "sk-ant-test",
    kieTopUpTier: "standard",
    filterThreshold: 0.4,
    distillArticles: true,
    distillPdfs: true,
    filterToolCalls: "moderate",
    retrievalDiversity: 0.3,
    projects: {},
    notifications: false,
    workflowTranscripts: "exclude",
    agentTranscripts: "exclude",
    logQueries: false,
    embeddingProvider: "none",
    models: { classify: "claude-haiku-4-5-20251001", distill: "claude-sonnet-4-6" },
  };
}

function fakeProvider(texts: string[], fail = false): EmbeddingProvider {
  return {
    name: "ollama",
    modelName: "nomic-embed-text",
    dimensions: 2,
    maxInputChars: 8192,
    available: async () => true,
    embedDoc: async (text: string) => {
      if (fail) throw new Error("connection refused");
      texts.push(text);
      return { embedding: [0.6, 0.8], sentChars: text.length, truncated: false };
    },
    embedQuery: async () => [0.6, 0.8],
    provenance: () => ({ model: "nomic-embed-text", dim: 2 }),
  };
}

let dir: string;
let src: string;
let cfg: Config;
let db: StateDb;
let embedded: string[];
let writer: VaultWriter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-ingest-"));
  src = join(dir, "Meetings", "2026-11-20 0930 Launch sync.md");
  mkdirSync(join(dir, "Meetings"));
  copyFileSync(FIXTURE, src);
  cfg = makeCfg(join(dir, "vault"));
  db = new StateDb(join(dir, "vir.db"));
  embedded = [];
  writer = new VaultWriter(cfg, db, fakeProvider(embedded));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const meetingsDir = (): string => join(cfg.vaultPath, "vir", "meetings");

describe("ingestNote", () => {
  it("creates one vault note with the summary, no transcript, and embeds it", async () => {
    const r = await ingestNote(src, "muninn", {}, { db, writer });
    expect(r).toMatchObject({
      id: "2026-11-20-0930-launch-sync",
      relPath: "meetings/2026-11-20-0930-launch-sync.md",
      status: "created",
      embedding: "embedded",
    });
    const note = readFileSync(r.notePath, "utf8");
    expect(note).toContain("type: meeting");
    expect(note).toContain(`source_path: ${JSON.stringify(src)}`);
    expect(note).toContain("## Odluke");
    expect(note).not.toContain("transkriptreč");
    expect(note.startsWith(embedded[0] ?? "?")).toBe(true);
    const row = db.getMeeting(r.id);
    expect(row?.hasEmbedding).toBe(true);
    expect(row?.content).toBe(embedded[0]);
    expect(row?.content).not.toContain("[[meeting]]");
    expect(readFileSync(join(cfg.vaultPath, "vir", "index.md"), "utf8")).toContain(
      "[[meetings/2026-11-20-0930-launch-sync|Launch sync]]",
    );
  });

  it("running twice leaves one note, one row, one index line, and keeps the vector", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    const again = await ingestNote(src, "muninn", {}, { db, writer });
    expect(again.status).toBe("unchanged");
    expect(again.embedding).toBe("kept");
    expect(readdirSync(meetingsDir())).toEqual(["2026-11-20-0930-launch-sync.md"]);
    expect(db.listMeetings()).toHaveLength(1);
    expect(embedded).toHaveLength(1);
    const index = readFileSync(join(cfg.vaultPath, "vir", "index.md"), "utf8");
    expect(index.match(/launch-sync\|Launch sync/g)).toHaveLength(1);
  });

  it("a renamed source updates the same note and re-embeds the new text", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    const moved = join(dir, "Meetings", "Launch sync (renamed).md");
    renameSync(src, moved);
    const r = await ingestNote(moved, "muninn", {}, { db, writer });
    expect(r.status).toBe("updated");
    expect(r.embedding).toBe("embedded");
    expect(readdirSync(meetingsDir())).toHaveLength(1);
    expect(db.getMeeting(r.id)?.sourcePath).toBe(moved);
    expect(readFileSync(r.notePath, "utf8")).toContain("Launch%20sync%20(renamed).md");
    expect(embedded).toHaveLength(2);
  });

  it("an edit NULLs the old vector even when re-embedding fails, and the sweep heals it", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    writeFileSync(src, readFileSync(src, "utf8").replace("utorak", "sredu"));
    const failing = new VaultWriter(cfg, db, fakeProvider([], true));
    const r = await ingestNote(src, "muninn", {}, { db, writer: failing });
    expect(r).toMatchObject({ status: "updated", embedding: "failed" });
    expect(db.getMeeting(r.id)?.hasEmbedding).toBe(false);
    expect(db.listMeetingEmbeddingTargets().map((t) => t.id)).toEqual([r.id]);

    const healed: string[] = [];
    const sweep = await sweepEmbeddings(db, undefined, fakeProvider(healed), writer.embeddingText);
    expect(sweep.embedded).toBe(1);
    expect(healed[0]).toContain("sredu");
    expect(db.getMeeting(r.id)?.hasEmbedding).toBe(true);
  });

  it("--with-transcript keeps the transcript in the vault copy", async () => {
    const r = await ingestNote(src, "muninn", { withTranscript: true }, { db, writer });
    expect(readFileSync(r.notePath, "utf8")).toContain("transkriptreč");
  });

  it("refuses non-Markdown, missing and non-Muninn files without writing anything", async () => {
    const txt = join(dir, "note.txt");
    writeFileSync(txt, readFileSync(FIXTURE, "utf8"));
    await expect(ingestNote(txt, "muninn", {}, { db, writer })).rejects.toThrow(/not a Markdown file/);
    await expect(ingestNote(join(dir, "nope.md"), "muninn", {}, { db, writer })).rejects.toThrow(
      /cannot read .*ENOENT/,
    );
    const plain = join(dir, "plain.md");
    writeFileSync(plain, "---\ntitle: x\n---\nhello\n");
    await expect(ingestNote(plain, "muninn", {}, { db, writer })).rejects.toThrow(/muninn: 1/);
    await expect(ingestNote(join(dir, "Meetings"), "muninn", {}, { db, writer })).rejects.toThrow();
    expect(db.listMeetings()).toHaveLength(0);
    expect(existsSync(meetingsDir())).toBe(false);
  });
});

describe("an ingested meeting in retrieval", () => {
  it("is found by TF-IDF search and served as category/type meeting", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    const { hits, method } = await searchWithOutcome(cfg, db, "lansiranje Lumen", 5);
    expect(method).toBe("tfidf");
    const hit = hits.find((h) => h.filePath.includes("/meetings/"));
    expect(hit).toBeDefined();
    if (!hit) return;
    expect(buildQueryResults([hit], join(cfg.vaultPath, "vir"))[0]?.category).toBe("meeting");
    expect(hitMeta(hit)).toMatchObject({ type: "meeting", category: "meeting", topic: "Launch sync" });
  });

  it("joins the embedding pool as a meeting row", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    const rows = db.getMeetingEmbeddings();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category: "meeting", topic: "Launch sync", embeddingModel: "nomic-embed-text" });
  });
});

const CAPTURE = (body = "Body about zeppelins."): string =>
  `---\nid: "0b9f7c1e-1111-4222-8333-444455556666"\ntitle: "Zeppelin post"\nkind: "article"\nproject: "virgram"\nurl: "https://example.com/x"\n---\n# Zeppelin post\n\n${body}\n`;

function captureFile(name: string, text = CAPTURE()): string {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}

describe("ingestNote --source capture", () => {
  it("writes captures/<id>.md, and the same content from another path keeps the vector", async () => {
    const r = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    expect(r).toMatchObject({
      relPath: "captures/0b9f7c1e-1111-4222-8333-444455556666.md",
      status: "created",
      embedding: "embedded",
    });
    const again = await ingestNote(captureFile("b.md"), "capture", {}, { db, writer });
    expect(again).toMatchObject({ status: "unchanged", embedding: "kept" });
    expect(embedded).toHaveLength(1);
  });

  it("refuses an id that belongs to the other source, both ways, and leaves that note alone", async () => {
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    const before = readFileSync(m.notePath, "utf8");
    const clash = captureFile("c.md", `---\nid: ${m.id}\ntitle: x\n---\nb\n`);
    await expect(ingestNote(clash, "capture", {}, { db, writer })).rejects.toThrow(/already belongs to source muninn/);
    expect(readFileSync(m.notePath, "utf8")).toBe(before);
    expect(db.getMeeting(m.id)?.source).toBe("muninn");

    const c = await ingestNote(captureFile("d.md"), "capture", {}, { db, writer });
    const reverse = captureFile("e.md", `---\nmuninn: 1\nid: "${c.id}"\n---\nb\n`);
    await expect(ingestNote(reverse, "muninn", {}, { db, writer })).rejects.toThrow(/already belongs to source capture/);
    expect(db.getMeeting(c.id)?.source).toBe("capture");
  });

  it("is served as its own type, not as a meeting", async () => {
    await ingestNote(src, "muninn", {}, { db, writer });
    await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    expect(db.getMeetingEmbeddings().map((r) => r.category).sort()).toEqual(["capture", "meeting"]);
    const { hits } = await searchWithOutcome(cfg, db, "zeppelins", 5);
    const hit = hits.find((h) => h.filePath.includes("/captures/"));
    expect(hit).toBeDefined();
    if (!hit) return;
    expect(buildQueryResults([hit], join(cfg.vaultPath, "vir"))[0]?.category).toBe("capture");
    expect(hitMeta(hit)).toEqual({
      topic: "Zeppelin post",
      type: "capture",
      category: "article",
      project: "virgram",
      url: "https://example.com/x",
    });
  });
});

describe("index.md rebuild", () => {
  it("keeps captures and meetings, and removing one leaves the other's row", async () => {
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    writer.regenerateIndex();
    const index = (): string => readFileSync(join(cfg.vaultPath, "vir", "index.md"), "utf8");
    expect(index()).toContain("| Zeppelin post | article | virgram | [[captures/0b9f7c1e-1111-4222-8333-444455556666|Zeppelin post]] |");
    expect(index()).toContain("| 2026-11-20 | Launch sync | meeting | meeting | [[meetings/2026-11-20-0930-launch-sync|Launch sync]] |");
    removeNote(c.id, "capture", { db, writer });
    expect(index()).not.toContain(c.id);
    expect(index()).toContain(m.id);
  });
});

describe("removeNote", () => {
  const indexText = (): string => readFileSync(join(cfg.vaultPath, "vir", "index.md"), "utf8");

  it("removes the file, the index line and the row, and is safe to repeat", async () => {
    const r = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    expect(indexText()).toContain(r.id);
    expect(removeNote(r.id, "capture", { db, writer })).toEqual({ status: "removed" });
    expect(existsSync(r.notePath)).toBe(false);
    expect(db.getMeeting(r.id)).toBeNull();
    expect(indexText()).not.toContain(r.id);
    expect(removeNote(r.id, "capture", { db, writer })).toEqual({ status: "absent" });
  });

  it("never touches a note from another source", async () => {
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    expect(removeNote(m.id, "capture", { db, writer })).toEqual({ status: "absent" });
    expect(existsSync(m.notePath)).toBe(true);
    expect(db.getMeeting(m.id)).not.toBeNull();
  });

  it("still clears the row when the file was already deleted by hand", async () => {
    const r = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    rmSync(r.notePath);
    expect(removeNote(r.id, "capture", { db, writer })).toEqual({ status: "removed" });
    expect(db.getMeeting(r.id)).toBeNull();
  });
});

describe("ingestCommand arguments", () => {
  it("wants either a file or --remove, not both and not neither", async () => {
    await expect(ingestCommand("a.md", { source: "capture", remove: "x" })).rejects.toThrow(/either a file or --remove/);
    await expect(ingestCommand(undefined, { source: "capture" })).rejects.toThrow(/either a file or --remove/);
  });

  it("allows --remove only for captures", async () => {
    await expect(ingestCommand(undefined, { source: "muninn", remove: "x" })).rejects.toThrow(
      /only supported for --source capture/,
    );
  });
});

describe("Connections block", () => {
  const text = (p: string): string => readFileSync(p, "utf8");
  // A capture and a session note that are far closer to each other than to anything else
  function seedSession(id: string, topic: string, embedding: number[]): void {
    const dirPath = join(cfg.vaultPath, "vir", "patterns");
    mkdirSync(dirPath, { recursive: true });
    const note = `---\ntopic: ${topic}\n---\nbody\n`;
    db.record({ path: `/p/${id}.jsonl`, hash: id, skipped: false, notePaths: [], content: note, category: "pattern", topic, project: "vir", confidence: 1, startedAt: "2026-12-01T00:00:00Z" });
    db.storeEmbedding(id, embedding, { model: "nomic-embed-text", dim: embedding.length });
    for (const e of db.getEmbeddings(join(cfg.vaultPath, "vir"))) writeFileSync(e.filePath, note);
  }

  it("links a capture to its hub and project, and a meeting to its hub", async () => {
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    expect(text(c.notePath)).toMatch(/Category: \[\[capture\]\]\nProject: \[\[virgram\]\]\n$/);
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    expect(text(m.notePath)).toMatch(/Category: \[\[meeting\]\]\n$/);
  });

  it("adds a bridge, keeps it on re-ingest, leaves the vector alone, and writes nothing when repeated", async () => {
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    db.storeMeetingEmbedding(c.id, [1, 1, 0], { model: "nomic-embed-text", dim: 3 });
    for (let i = 0; i < 6; i += 1) {
      const f = captureFile(`f${i}.md`, `---\nid: filler-${i}\ntitle: Filler ${i}\n---\nx\n`);
      const r = await ingestNote(f, "capture", {}, { db, writer });
      db.storeMeetingEmbedding(r.id, [1, 0, i % 2 ? 0.1 : -0.1], { model: "nomic-embed-text", dim: 3 });
    }
    seedSession("aaaaaaaa-1", "Airships", [1, 1, 0]);
    for (let i = 0; i < 6; i += 1) seedSession(`bbbbbbb${i}-1`, `Other ${i}`, [1, 0, i % 2 ? 0.1 : -0.1]);

    expect(linkGalaxies(db, writer)).toMatchObject({ bridges: [{ from: "Zeppelin post", to: "Airships" }], updated: 1 });
    expect(text(c.notePath)).toMatch(/Connects to: \[\[patterns\/airships-aaaaaaaa\|Airships\]\]\n$/);
    expect(db.getMeeting(c.id)?.hasEmbedding).toBe(true);
    expect(linkGalaxies(db, writer).updated).toBe(0);
    await ingestNote(captureFile("b.md"), "capture", {}, { db, writer });
    expect(text(c.notePath)).toContain("Connects to: [[patterns/airships-aaaaaaaa|Airships]]");
  });

  it("dry run writes nothing, and a file deleted by hand stays deleted", async () => {
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    writeFileSync(c.notePath, "edited");
    expect(linkGalaxies(db, writer, { dry: true }).updated).toBe(1);
    expect(text(c.notePath)).toBe("edited");
    linkGalaxies(db, writer);
    expect(text(c.notePath)).toMatch(/^edited\n\n<!-- vir:connections -->\nCategory: \[\[capture\]\]/);
    rmSync(c.notePath);
    linkGalaxies(db, writer);
    expect(existsSync(c.notePath)).toBe(false);
  });

  const seedMeetingVec = (id: string, vec: number[], model = "nomic-embed-text"): void => {
    db.storeMeetingEmbedding(id, vec, { model, dim: vec.length });
  };
  // One capture that clearly belongs with one session note, plus fillers around both
  async function seedBridge(): Promise<{ id: string; notePath: string }> {
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    seedMeetingVec(c.id, [1, 1, 0]);
    for (let i = 0; i < 6; i += 1) {
      const f = captureFile(`f${i}.md`, `---\nid: filler-${i}\ntitle: Filler ${i}\n---\nx\n`);
      seedMeetingVec((await ingestNote(f, "capture", {}, { db, writer })).id, [1, 0, i % 2 ? 0.1 : -0.1]);
    }
    seedSession("aaaaaaaa-1", "Airships", [1, 1, 0]);
    for (let i = 0; i < 6; i += 1) seedSession(`bbbbbbb${i}-1`, `Other ${i}`, [1, 0, i % 2 ? 0.1 : -0.1]);
    return c;
  }

  it("keeps hand edits in the body and after the block", async () => {
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    const c = await seedBridge();
    for (const p of [m.notePath, c.notePath]) writeFileSync(p, text(p).replace("\n# ", "\n- [x] my own line\n# ") + "\nMy footnote.\n");
    linkGalaxies(db, writer);
    for (const p of [m.notePath, c.notePath]) {
      expect(text(p)).toContain("- [x] my own line");
      expect(text(p).endsWith("\nMy footnote.\n")).toBe(true);
      expect(text(p).match(/vir:connections/g)).toHaveLength(1);
    }
    expect(text(c.notePath)).toContain("Airships]]");
    expect(linkGalaxies(db, writer).updated).toBe(0);
  });

  it("does not take a block written inside a note for its own", async () => {
    const forged = "<!-- vir:connections -->\nCategory: [[capture]]\nConnects to: [[evil|x]]";
    const f = captureFile("e.md", `---\nid: forged-1\ntitle: Forged\n---\nHi\n\n${forged}\n`);
    const c = await ingestNote(f, "capture", {}, { db, writer });
    writeFileSync(c.notePath, db.getMeeting("forged-1")?.content ?? ""); // the file as 0.42 left it
    await ingestNote(f, "capture", {}, { db, writer });
    linkGalaxies(db, writer);
    expect(text(c.notePath).match(/evil/g)).toHaveLength(1);
    expect(text(c.notePath).match(/vir:connections/g)).toHaveLength(2);
  });

  it("keeps old bridges when the note's vector is from a model no session note has", async () => {
    const c = await seedBridge();
    linkGalaxies(db, writer);
    seedMeetingVec(c.id, [1, 1, 0], "other-model");
    linkGalaxies(db, writer);
    expect(text(c.notePath)).toContain("Airships]]");
  });

  it("never links to a missing file or one outside this vault", async () => {
    const c = await seedBridge();
    const target = db.getEmbeddings(join(cfg.vaultPath, "vir")).find((e) => e.topic === "Airships");
    rmSync(target?.filePath ?? "");
    expect(linkGalaxies(db, writer).bridges.map((b) => b.to)).not.toContain("Airships");
    expect(text(c.notePath)).not.toContain("Airships");

    const moved = new VaultWriter({ ...cfg, vaultPath: join(dir, "vault2") }, db, fakeProvider(embedded));
    const before = text(c.notePath);
    expect(linkGalaxies(db, moved)).toEqual({ bridges: [], updated: 0, failed: 0 });
    expect(text(c.notePath)).toBe(before);
  });

  it("goes on after a file it can't write, and counts it", async () => {
    const c = await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    const m = await ingestNote(src, "muninn", {}, { db, writer });
    for (const p of [c.notePath, m.notePath]) writeFileSync(p, "edited");
    chmodSync(c.notePath, 0o444);
    expect(linkGalaxies(db, writer)).toMatchObject({ updated: 1, failed: 1 });
    expect(text(m.notePath)).toContain("[[meeting]]");
  });

  it("is never embedded, not even by the sweep", async () => {
    const failing = new VaultWriter(cfg, db, fakeProvider([], true));
    await ingestNote(captureFile("a.md"), "capture", {}, { db, writer: failing });
    const healed: string[] = [];
    await sweepEmbeddings(db, undefined, fakeProvider(healed), writer.embeddingText);
    expect(healed).toHaveLength(1);
    expect(healed[0]).not.toMatch(/vir:connections|\[\[capture\]\]/);
  });

  it("is not searchable text", async () => {
    await ingestNote(captureFile("a.md"), "capture", {}, { db, writer });
    expect((await searchWithOutcome(cfg, db, "connections", 5)).hits).toEqual([]);
    expect((await searchWithOutcome(cfg, db, "zeppelins", 5)).hits).toHaveLength(1);
  });
});

describe("search across galaxies", () => {
  const add = async (n: number, project: string): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      await ingestNote(captureFile(`${project}${i}.md`, `---\nid: ${project}-${i}\ntitle: T ${project} ${i}\nproject: ${project}\n---\nzeppelin\n`), "capture", {}, { db, writer });
    }
  };
  const own = (n: number): void => {
    const d = join(cfg.vaultPath, "vir", "patterns");
    mkdirSync(d, { recursive: true });
    for (let i = 0; i < n; i += 1) writeFileSync(join(d, `p${i}.md`), `---\ntopic: P ${i}\nproject: mine\n---\nzeppelin notes and a few other words here\n`);
  };
  const dirs = (hits: Array<{ title: string }>): string[] => hits.map((h) => h.title.split("/")[0] ?? "");

  it("puts own notes first and caps captures", async () => {
    own(10);
    await add(6, "reading");
    const { hits } = await searchWithOutcome(cfg, db, "zeppelin", 5);
    expect(dirs(hits)).toEqual(["patterns", "patterns", "patterns", "captures", "captures"]);
  });

  it("filters before it splits, so a project's captures are all found", async () => {
    own(40);
    await add(8, "other");
    await add(8, "reading");
    const keep = (h: { title: string; content: string }): boolean => hitMeta(h as never).project === "reading";
    const { hits } = await searchWithOutcome(cfg, db, "zeppelin", 5, { pool: 25, keep });
    expect(hits).toHaveLength(5);
    expect(hits.every((h) => hitMeta(h).project === "reading")).toBe(true);
  });
});
