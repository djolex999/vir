import {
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
    expect(embedded).toEqual([note]);
    const row = db.getMeeting(r.id);
    expect(row?.hasEmbedding).toBe(true);
    expect(row?.content).toBe(note);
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
