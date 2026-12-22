import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_PATH, DAEMON_LOG_PATH, STATE_PATH, VIR_DIR } from "../config.js";
import { COST_LOG_PATH, type CostRecord } from "../cost/log.js";
import type { DaemonStatus } from "../daemon/index.js";
import { PREFLIGHT_FAIL_MARKER_PATH } from "../diagnostics/preflightFailure.js";
import { OllamaProvider } from "../search/provider.js";
import { QUERY_LOG_PATH, type QueryLogRecord } from "../search/queryLog.js";
import { StateDb } from "../state/db.js";
import {
  embeddingsConnection,
  gatherDashboard,
  mcpConnection,
  providerConnection,
  runsConnection,
  sourceConnection,
  transcriptFolder,
  vaultConnection,
  type Probes,
} from "./gather.js";

const llm = vi.hoisted(() => ({ callLLM: vi.fn() }));
vi.mock("../pipeline/distiller.js", async (original) => ({
  ...(await original<typeof import("../pipeline/distiller.js")>()),
  callLLM: llm.callLLM,
}));

const NOW = new Date("2026-12-22T08:00:00.000Z");
const ago = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);
const folder = (jsonl: number, zst = 0) => ({
  jsonl,
  zst,
  newest: jsonl > 0 ? "2026-12-22T07:00:00.000Z" : null,
});
const daemon = (over: Partial<DaemonStatus> = {}): DaemonStatus => ({
  installed: true,
  active: true,
  method: "launchd",
  cadenceHours: null,
  configPath: null,
  staleLabel: null,
  ...over,
});

describe("sourceConnection", () => {
  const base = { id: "codex", dir: "/s", folder: folder(3), fallback: null } as const;

  it.each([
    ["session files", base, "connected"],
    ["a missing folder", { ...base, folder: null }, "broken"],
    ["only compressed files", { ...base, folder: folder(0, 52) }, "broken"],
    ["an empty folder", { ...base, folder: folder(0) }, "unknown"],
    ["no configured folder", { ...base, dir: undefined, folder: null }, "not-set-up"],
  ] as const)("with %s is %s", (_name, input, state) => {
    expect(sourceConnection(input).state).toBe(state);
  });

  it("points at vir init when the agent is on this machine but not configured", () => {
    const c = sourceConnection({ ...base, dir: undefined, folder: null, fallback: folder(4) });
    expect(c.fix).toBe("vir init");
  });

  it("names the Node version when compressed sessions can't be read", () => {
    const unset = sourceConnection({ ...base, dir: undefined, folder: null, fallback: folder(0, 52) });
    expect(unset).toMatchObject({ state: "not-set-up", fix: null });
    for (const c of [unset, sourceConnection({ ...base, folder: folder(0, 52) })]) {
      expect(c.detail).toContain("52");
      expect(c.detail).toContain("Node 22.15");
    }
  });

  it("says so when only some files can't be read", () => {
    const c = sourceConnection({ ...base, folder: folder(3, 2) });
    expect(c.state).toBe("connected");
    expect(c.detail).toContain("2 compressed");
    expect(c.detail).toContain("Node 22.15");
  });
});

describe("mcpConnection", () => {
  it.each([
    ["registered", true, "connected", null],
    ["not-registered", true, "not-set-up", "vir mcp install"],
    ["not-registered", false, "not-set-up", null],
    ["unknown", true, "unknown", null],
  ] as const)("%s (claude installed: %s) is %s", (registration, claude, state, fix) => {
    expect(mcpConnection(registration, claude, null)).toMatchObject({ state, fix });
  });
});

describe("providerConnection", () => {
  const base = {
    provider: "claude-cli",
    cliFound: true,
    codexLogin: null,
    marker: null,
    lastCall: "2026-12-22T07:00:00.000Z",
  } as const;
  const marker = { at: "2026-12-22T03:18:00.000Z", provider: "claude-cli", message: "no response within 15s" };

  it("is connected after a logged call with no failure", () => {
    expect(providerConnection(base)).toMatchObject({ state: "connected", fix: null });
  });
  it("is unknown before the first call", () => {
    expect(providerConnection({ ...base, lastCall: null }).state).toBe("unknown");
  });
  it("is broken without its CLI", () => {
    expect(providerConnection({ ...base, cliFound: false }).state).toBe("broken");
  });
  it("stays broken after a failed run even when a later call worked", () => {
    const c = providerConnection({ ...base, marker });
    expect(c).toMatchObject({ state: "broken", fix: "vir doctor", lastActivity: base.lastCall });
    expect(c.detail).toContain("no response within 15s");
    expect(c.detail).toContain("A later call worked");
  });
  it("doesn't claim a later call when there wasn't one", () => {
    const c = providerConnection({ ...base, marker, lastCall: "2026-12-21T00:00:00.000Z" });
    expect(c.detail).not.toContain("later call");
  });
  it("ignores a failure of a provider no longer in use", () => {
    expect(providerConnection({ ...base, marker: { ...marker, provider: "kie" } }).state).toBe("connected");
  });
  it("offers the login when the failure was a logged-out CLI", () => {
    const c = providerConnection({ ...base, marker: { ...marker, message: "OAuth session expired" } });
    expect(c.fix).toBe("claude");
    expect(c.fixNote).toContain("/login");
  });
  it("is broken when Codex is logged out, unknown when its check fails", () => {
    const codex = { ...base, provider: "codex-cli" } as const;
    expect(providerConnection({ ...codex, codexLogin: { code: 1, stdout: "Not logged in" } })).toMatchObject({
      state: "broken",
      fix: "codex login",
    });
    expect(providerConnection({ ...codex, codexLogin: { code: null, stdout: "", error: "timed out" } }).state).toBe("unknown");
    expect(providerConnection({ ...codex, codexLogin: { code: 0, stdout: "Logged in using ChatGPT" } }).state).toBe("connected");
  });
  it("removes secrets from the failure text", () => {
    const key = "sk-ant-api03-" + "a1B2".repeat(12);
    expect(providerConnection({ ...base, marker: { ...marker, message: `bad key ${key}` } }).detail).not.toContain(key);
  });
});

describe("embeddingsConnection", () => {
  const ollama = new OllamaProvider();
  const base = { choice: undefined, provider: ollama, probeOk: true, storedModels: ["nomic-embed-text"], lastActivity: null };

  it.each([
    ["a matching model", base, "connected", null],
    ["search set to keywords", { ...base, choice: "none", provider: null }, "not-set-up", "vir embed --setup"],
    ["nothing set up", { ...base, provider: null, storedModels: [] }, "not-set-up", "vir embed --setup"],
    ["stored vectors and Ollama off", { ...base, provider: null }, "broken", "ollama serve"],
    ["Ollama configured and off", { ...base, choice: "ollama", provider: null, storedModels: [] }, "broken", "ollama serve"],
    ["the local model configured and missing", { ...base, choice: "local", provider: null, storedModels: [] }, "broken", "vir embed --setup"],
    ["a failing test embedding", { ...base, probeOk: false }, "broken", "ollama pull nomic-embed-text"],
    ["vectors from another model", { ...base, storedModels: ["nomic-embed-text", "bge"] }, "broken", "vir embed --force"],
  ] as const)("with %s", (_name, input, state, fix) => {
    expect(embeddingsConnection({ ...input, storedModels: [...input.storedModels] })).toMatchObject({ state, fix });
  });
});

describe("runsConnection", () => {
  const recent = "2026-12-22T05:00:00.000Z";
  it.each([
    ["running on time", daemon(), recent, "connected", null],
    ["not installed", daemon({ installed: false, active: false }), recent, "not-set-up", "vir schedule install"],
    ["stopped", daemon({ active: false }), recent, "broken", "vir schedule install"],
    ["overdue", daemon(), "2026-12-20T00:00:00.000Z", "broken", "vir schedule install"],
    ["installed but never run", daemon(), null, "unknown", null],
    ["under an old name", daemon({ staleLabel: "com.old" }), recent, "connected", "vir schedule install"],
  ] as const)("when %s", (_name, ds, lastRun, state, fix) => {
    expect(runsConnection(ds, lastRun, 4, NOW)).toMatchObject({ state, fix });
  });
});

describe("vaultConnection", () => {
  it("is connected when writable and broken when not", () => {
    expect(vaultConnection("~/Vir", true, null)).toMatchObject({ state: "connected", fix: null });
    expect(vaultConnection("~/Vir", false, null)).toMatchObject({ state: "broken", fix: "vir init" });
  });
});

// The rest runs against the throwaway $HOME from vitest.setup.ts.
describe("gatherDashboard", () => {
  const projects = join(homedir(), ".claude", "projects");
  const vault = join(homedir(), "Vault");
  const probes = (over: Partial<Probes> = {}): Probes => ({
    mcp: async () => "registered",
    claudeAvailable: async () => true,
    codexLogin: () => null,
    daemon: async () => daemon(),
    embedding: async () => null,
    embedProbe: async () => null,
    ...over,
  });
  const put = (path: string, text: string, mtime?: Date): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    if (mtime) utimesSync(path, mtime, mtime);
  };
  const config = (over: Record<string, unknown> = {}): void =>
    put(
      CONFIG_PATH,
      JSON.stringify({ configVersion: 1, vaultPath: vault, claudeProjectsDir: projects, provider: "claude-cli", ...over }),
    );
  const query = (over: Partial<QueryLogRecord>): string =>
    JSON.stringify({ ts: "2026-12-22T06:00:00.000Z", source: "mcp", query: "q", type: "all", method: "tfidf", degraded: false, degradedReason: null, provider: null, candidates: 1, excludedModel: 0, latencyMs: 1, hits: [], ...over }) + "\n";
  const note = (db: StateDb, id: string, project: string, startedAt: string): void => {
    db.record({
      skipped: false,
      path: join(projects, `-code-${project}`, `${id}.jsonl`),
      hash: id,
      notePaths: [],
      content: "body",
      category: "gotcha",
      topic: `note ${id}`,
      project,
      confidence: 0.9,
      startedAt,
    });
  };

  beforeEach(() => {
    mkdirSync(VIR_DIR, { recursive: true });
    mkdirSync(vault, { recursive: true });
    llm.callLLM.mockClear();
  });
  afterEach(() => {
    chmodSync(vault, 0o755);
    for (const p of [VIR_DIR, vault, join(homedir(), ".claude"), join(homedir(), ".codex")]) {
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("works on a fresh install and creates nothing", async () => {
    const d = await gatherDashboard(NOW, probes({ mcp: async () => "not-registered", daemon: async () => daemon({ installed: false }) }));
    expect(d.config).toBe("missing");
    expect(d.connections).toHaveLength(7);
    const states = Object.fromEntries(d.connections.map((c) => [c.id, c.state]));
    expect(states).toEqual({
      claude: "unknown", codex: "unknown", runs: "not-set-up", provider: "unknown",
      vault: "unknown", embeddings: "unknown", mcp: "not-set-up",
    });
    expect(existsSync(STATE_PATH)).toBe(false);
    expect(existsSync(CONFIG_PATH)).toBe(false);
  });

  it("never puts the content of a broken config on the page", async () => {
    const key = "sk-ant-" + "x9".repeat(20);
    for (const text of [`{"anthropicApiKey": ${key}`, JSON.stringify({ vaultPath: "/v", provider: key })]) {
      put(CONFIG_PATH, text);
      const d = await gatherDashboard(NOW, probes());
      expect(d.config).toBe("invalid");
      expect(JSON.stringify(d)).not.toContain(key.slice(0, 12));
    }
  });

  it("gathers a working install without calling a model or changing the database", async () => {
    config({ projects: { alpha: "include" } });
    const db = new StateDb();
    note(db, "n1", "alpha", ago(1).toISOString());
    note(db, "n2", "gone", ago(40).toISOString());
    db.close();
    put(join(projects, "-code-alpha", "n1.jsonl"), "{}", ago(1));
    put(COST_LOG_PATH, JSON.stringify({ ts: ago(0).toISOString(), provider: "claude-cli" } satisfies Partial<CostRecord>) + "\n");
    put(DAEMON_LOG_PATH, "run\n", ago(0.1));

    const d = await gatherDashboard(NOW, probes());
    expect(d.config).toBe("valid");
    expect(d.connections.map((c) => [c.id, c.state])).toEqual([
      ["claude", "connected"], ["codex", "not-set-up"], ["runs", "connected"], ["provider", "connected"],
      ["vault", "connected"], ["embeddings", "not-set-up"], ["mcp", "connected"],
    ]);
    expect(d.notes).toMatchObject({ ok: true, data: { total: 2, last7Days: 1 } });
    expect(d.notes.ok && d.notes.data.latest.map((n) => n.title)).toEqual(["note n1", "note n2"]);
    expect(d.projects.ok && d.projects.data.find((p) => p.name === "gone")).toMatchObject({ notes: 1, sessions: 0, decision: "undecided" });
    expect(d.connections.find((c) => c.id === "vault")?.lastActivity).toBe(ago(1).toISOString());
    expect(llm.callLLM).not.toHaveBeenCalled();
  });

  it("counts undecided sessions by age, and never calls included ones at risk", async () => {
    config({ projects: { "-code-kept": "include" } });
    for (const [name, days] of [["old", 31], ["soon", 25], ["new", 2]] as const) {
      put(join(projects, "-code-wait", `${name}.jsonl`), "{}", ago(days));
    }
    put(join(projects, "-code-kept", "k.jsonl"), "{}", ago(40));
    const d = await gatherDashboard(NOW, probes());
    const by = (n: string) => (d.projects.ok ? d.projects.data.find((p) => p.name === n) : undefined);
    expect(by("-code-wait")).toMatchObject({ decision: "undecided", pending: 3, overdue: 1, atRisk: 1 });
    expect(by("-code-kept")).toMatchObject({ decision: "include", overdue: 0, atRisk: 0 });
    expect(existsSync(STATE_PATH)).toBe(false);
  });

  it("shows the last 10 queries, newest first, scrubbed and cut", async () => {
    config();
    const key = "sk-ant-api03-" + "a1B2".repeat(12);
    put(QUERY_LOG_PATH, Array.from({ length: 12 }, (_, i) => query({ query: `q${i}` })).join("") + query({ query: `${key} ${"long ".repeat(60)}` }));
    const d = await gatherDashboard(NOW, probes());
    if (d.queries === "off" || !d.queries.ok) throw new Error("expected queries");
    expect(d.queries.data).toHaveLength(10);
    expect(d.queries.data[0]?.text.length).toBeLessThanOrEqual(120);
    expect(d.queries.data[0]?.text).not.toContain(key);
    expect(d.queries.data[1]?.text).toBe("q11");
  });

  it("shows no old queries once logging is off", async () => {
    config({ logQueries: false });
    put(QUERY_LOG_PATH, query({ query: "secret plan" }));
    const d = await gatherDashboard(NOW, probes());
    expect(d.queries).toBe("off");
    expect(JSON.stringify(d)).not.toContain("secret plan");
  });

  it("reports a failed last run", async () => {
    config();
    put(PREFLIGHT_FAIL_MARKER_PATH, JSON.stringify({ at: ago(0.2).toISOString(), provider: "claude-cli", message: "no response" }));
    expect((await gatherDashboard(NOW, probes())).lastRun.failure).toBe("no response");
  });

  it.each([
    ["mcp", { mcp: async () => { throw new Error("boom"); } }],
    ["runs", { daemon: async () => { throw new Error("boom"); } }],
    ["embeddings", { embedding: async () => { throw new Error("boom"); } }],
  ] as const)("turns a throwing %s check into one unknown row", async (id, over) => {
    config();
    const d = await gatherDashboard(NOW, probes(over));
    expect(d.connections).toHaveLength(7);
    const failed = d.connections.filter((c) => c.detail.includes("boom"));
    expect(failed.map((c) => [c.id, c.state])).toEqual([[id, "unknown"]]);
  });

  it("asks whether Claude Code is installed only when its MCP answer leaves that open", async () => {
    config();
    const claudeAvailable = vi.fn(async () => false);
    const found = await gatherDashboard(NOW, probes({ claudeAvailable }));
    expect(claudeAvailable).not.toHaveBeenCalled();
    expect(found.connections.find((c) => c.id === "provider")?.state).toBe("unknown");
    const missing = await gatherDashboard(NOW, probes({ claudeAvailable, mcp: async () => "not-registered" }));
    expect(missing.connections.find((c) => c.id === "provider")?.state).toBe("broken");
  });

  it("explains an unreadable database and keeps the rest", async () => {
    config();
    put(STATE_PATH, "not a database, but long enough to be read as one".repeat(20));
    const d = await gatherDashboard(NOW, probes());
    expect(d.notes.ok).toBe(false);
    expect(d.projects.ok).toBe(false);
    expect(d.connections.find((c) => c.id === "embeddings")?.state).toBe("unknown");
    expect(d.connections.find((c) => c.id === "mcp")?.state).toBe("connected");
  });
});

describe("transcriptFolder", () => {
  const root = join(homedir(), "tf");
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("counts compressed sessions as readable only when this Node can read them", () => {
    mkdirSync(join(root, "a", "b"), { recursive: true });
    const put = (rel: string, days: number): void => {
      writeFileSync(join(root, rel), "");
      utimesSync(join(root, rel), ago(days), ago(days));
    };
    put("a/one.jsonl", 3);
    put("a/one.jsonl.zst", 3); // the same session in both forms counts once
    put("a/b/two.jsonl.zst", 1);
    expect(transcriptFolder(root, true)).toEqual({ jsonl: 2, zst: 0, newest: ago(1).toISOString() });
    expect(transcriptFolder(root, false)).toEqual({ jsonl: 1, zst: 1, newest: ago(3).toISOString() });
    expect(transcriptFolder(join(root, "nope"), true)).toBeNull();
  });

  it("only compressed sessions: connected or vir init when readable, broken when not", () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "one.jsonl.zst"), "");
    const at = (dir: string | undefined, readable: boolean) => {
      const f = transcriptFolder(root, readable);
      return sourceConnection({ id: "codex", dir, folder: dir ? f : null, fallback: dir ? null : f });
    };
    expect(at(root, true).state).toBe("connected");
    expect(at(undefined, true)).toMatchObject({ state: "not-set-up", fix: "vir init" });
    expect(at(root, false).state).toBe("broken");
    expect(at(undefined, false)).toMatchObject({ state: "not-set-up", fix: null });
  });
});
