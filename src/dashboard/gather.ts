import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SOURCE_DIRS } from "../cli/initConfig.js";
import { gatherProjectsReport } from "../cli/projects.js";
import { CONFIG_PATH, STATE_PATH, type Config } from "../config.js";
import { readCostLog } from "../cost/log.js";
import { status as daemonStatus, type DaemonStatus } from "../daemon/index.js";
import {
  checkConfig,
  checkDistillFailures,
  checkVaultPath,
  codexLoginCheck,
  codexLoginStatus,
  collapseHome,
  lastPollAt,
  type CodexLoginStatus,
} from "../diagnostics/doctor.js";
import {
  authRemedy,
  readPreflightFailure,
  type PreflightFailure,
} from "../diagnostics/preflightFailure.js";
import { isClaudeAvailable, mcpRegistration, type McpRegistration } from "../mcp/install.js";
import { classifyDaemonHealth } from "../output/json.js";
import { projectDecision } from "../pipeline/projects.js";
import { scrub } from "../pipeline/scrubber.js";
import { ZST, zstdSupported } from "../pipeline/transcriptFile.js";
import { EMBED_MODEL, probeEmbedding } from "../search/embedder.js";
import {
  resolveEmbeddingProvider,
  type EmbeddingProvider,
  type EmbeddingProviderChoice,
} from "../search/provider.js";
import { readQueryLog } from "../search/queryLog.js";
import { buildSources, resolveSource } from "../sources/registry.js";
import { StateDb, type KnowledgeStats } from "../state/db.js";
import { readVirVersion } from "../version.js";

export type ConnectionState = "connected" | "broken" | "not-set-up" | "unknown";
export type ConnectionId =
  | "claude"
  | "codex"
  | "runs"
  | "provider"
  | "vault"
  | "embeddings"
  | "mcp";

export interface Connection {
  id: ConnectionId;
  state: ConnectionState;
  detail: string;
  lastActivity: string | null;
  // vir's own text, never built from user data: it is shown as a command to run.
  fix: string | null;
  fixNote: string | null;
}

export interface DashboardProject {
  name: string;
  decision: "include" | "exclude" | "undecided";
  notes: number;
  lastNote: string | null;
  sessions: number; // 0 = none on disk
  pending: number;
  atRisk: number; // pending, in the last week before the agent may delete them
  overdue: number; // pending, past that point
}

export type Section<T> = { ok: true; data: T } | { ok: false; error: string };

export interface DashboardData {
  generatedAt: string;
  version: string;
  config: "valid" | "missing" | "invalid";
  // In the order a session travels.
  connections: Connection[];
  projects: Section<DashboardProject[]>;
  lastRun: { at: string | null; failure: string | null; lastProcessed: string | null };
  notes: Section<{
    total: number;
    last7Days: number;
    latest: Array<{ title: string; category: string; project: string; date: string | null }>;
  }>;
  failures: string | null;
  queries: Section<Array<{ at: string; source: "cli" | "mcp"; hits: number; text: string }>> | "off";
}

// Everything that starts a program or uses the network, so tests can stand in.
export interface Probes {
  mcp: () => Promise<McpRegistration>;
  claudeAvailable: () => Promise<boolean>;
  codexLogin: () => CodexLoginStatus | null;
  daemon: () => Promise<DaemonStatus>;
  embedding: (choice: EmbeddingProviderChoice | undefined) => Promise<EmbeddingProvider | null>;
  embedProbe: () => Promise<string | null>;
}

const MCP_TIMEOUT_MS = 15_000;
const REAL_PROBES: Probes = {
  mcp: () => mcpRegistration(MCP_TIMEOUT_MS),
  claudeAvailable: isClaudeAvailable,
  codexLogin: codexLoginStatus,
  daemon: daemonStatus,
  embedding: (choice) => resolveEmbeddingProvider(choice),
  embedProbe: probeEmbedding,
};

const DAY_MS = 86_400_000;
const AT_RISK_DAYS = 7;
const LIST_LENGTH = 10;
const QUERY_MAX_CHARS = 120;
const ERROR_MAX_CHARS = 200;
const DB_ERROR = "The database couldn't be read. If it is from an older vir, `vir status` upgrades it.";

// Scrub before cutting: half a key no longer looks like one.
function safeText(text: string, max: number): string {
  const flat = scrub(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

const errorText = (err: unknown): string =>
  safeText(err instanceof Error ? err.message : String(err), ERROR_MAX_CHARS);

const conn = (
  id: ConnectionId,
  state: ConnectionState,
  detail: string,
  rest: Partial<Pick<Connection, "lastActivity" | "fix" | "fixNote">> = {},
): Connection => ({ id, state, detail, lastActivity: null, fix: null, fixNote: null, ...rest });

export interface TranscriptFolder {
  jsonl: number; // sessions vir can read, compressed ones included when this Node can
  zst: number; // compressed sessions this Node can't read
  newest: string | null; // newest readable session
}

export function transcriptFolder(dir: string, zstReadable: boolean = zstdSupported): TranscriptFolder | null {
  if (!existsSync(dir)) return null;
  let jsonl = 0;
  let zst = 0;
  let newest = 0;
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return; // unreadable folder: the scanner skips it too
    }
    for (const name of names) {
      const full = join(d, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (name.endsWith(`.jsonl${ZST}`) && names.includes(name.slice(0, -ZST.length))) {
          continue; // the plain file is the same session
        } else if (name.endsWith(`.jsonl${ZST}`) && !zstReadable) zst += 1;
        else if (name.endsWith(".jsonl") || name.endsWith(`.jsonl${ZST}`)) {
          jsonl += 1;
          newest = Math.max(newest, st.mtimeMs);
        }
      } catch {
        // gone or unreadable: skip
      }
    }
  };
  walk(dir);
  return { jsonl, zst, newest: newest > 0 ? new Date(newest).toISOString() : null };
}

const count = (n: number, noun: string): string =>
  `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

const NEEDS_NODE = "Reading those needs Node 22.15 or newer.";

export function sourceConnection(i: {
  id: "claude" | "codex";
  dir: string | undefined;
  folder: TranscriptFolder | null;
  // The agent's default folder, looked at when none is configured.
  fallback: TranscriptFolder | null;
}): Connection {
  const agent = i.id === "claude" ? "Claude Code" : "Codex";
  if (i.dir === undefined) {
    if (i.fallback !== null && i.fallback.jsonl > 0) {
      return conn(i.id, "not-set-up", `${agent} is on this machine, but vir isn't reading its sessions.`, { fix: "vir init" });
    }
    if (i.fallback !== null && i.fallback.zst > 0) {
      return conn(i.id, "not-set-up", `${count(i.fallback.zst, "session file")} found, all compressed. ${NEEDS_NODE}`);
    }
    return conn(i.id, "not-set-up", `No ${agent} sessions found on this machine.`);
  }
  const dir = collapseHome(i.dir);
  if (i.folder === null) return conn(i.id, "broken", `${dir} doesn't exist.`, { fix: "vir init" });
  const { jsonl, zst, newest } = i.folder;
  if (jsonl === 0 && zst > 0) {
    return conn(i.id, "broken", `${count(zst, "session file")} in ${dir}, all compressed. ${NEEDS_NODE}`);
  }
  if (jsonl === 0) return conn(i.id, "unknown", `No sessions in ${dir} yet.`);
  const compressed = zst > 0 ? ` Another ${zst} compressed can't be read. ${NEEDS_NODE}` : "";
  return conn(i.id, "connected", `${count(jsonl, "session file")} in ${dir}.${compressed}`, { lastActivity: newest });
}

export function mcpConnection(
  registration: McpRegistration,
  claudeFound: boolean,
  lastActivity: string | null,
): Connection {
  if (registration === "registered") return conn("mcp", "connected", "Registered with Claude Code.", { lastActivity });
  if (registration === "unknown") return conn("mcp", "unknown", "`claude mcp get vir` failed or didn't answer in time.", { lastActivity });
  return claudeFound
    ? conn("mcp", "not-set-up", "vir isn't registered with Claude Code.", { lastActivity, fix: "vir mcp install" })
    : conn("mcp", "not-set-up", "Claude Code isn't installed.", { lastActivity });
}

export function providerConnection(i: {
  provider: Config["provider"];
  cliFound: boolean; // only meaningful for claude-cli
  codexLogin: CodexLoginStatus | null; // only meaningful for codex-cli
  marker: PreflightFailure | null;
  lastCall: string | null;
}): Connection {
  const at = { lastActivity: i.lastCall };
  if (i.provider === "claude-cli" && !i.cliFound) {
    return conn("provider", "broken", "claude-cli is the provider, but Claude Code isn't installed.", at);
  }
  if (i.provider === "codex-cli") {
    if (i.codexLogin === null) return conn("provider", "broken", "codex-cli is the provider, but Codex isn't installed.", at);
    if (i.codexLogin.error !== undefined) return conn("provider", "unknown", "`codex login status` failed or didn't answer in time.", at);
    if (codexLoginCheck(i.codexLogin).status !== "ok") return conn("provider", "broken", "Codex is logged out.", { ...at, fix: "codex login" });
  }
  // The marker comes from the last run, often the daemon, which has its own
  // environment. A call that worked from a shell doesn't clear it.
  if (i.marker !== null && i.marker.provider === i.provider) {
    const { at: failedAt, message } = i.marker;
    const later = i.lastCall !== null && Date.parse(i.lastCall) > Date.parse(failedAt) ? " A later call worked." : "";
    const detail = `The last run couldn't use ${i.provider}: ${safeText(message, ERROR_MAX_CHARS)}.${later}`.replace("..", ".");
    if (authRemedy(i.provider, message) !== null) {
      return i.provider === "claude-cli"
        ? conn("provider", "broken", detail, { ...at, fix: "claude", fixNote: "then type /login" })
        : conn("provider", "broken", detail, { ...at, fix: "codex login" });
    }
    return conn("provider", "broken", detail, {
      ...at,
      fix: "vir doctor",
      fixNote: i.provider === "codex-cli" ? null : "makes one small model call",
    });
  }
  if (i.lastCall === null) return conn("provider", "unknown", `${i.provider} is set up. No calls yet.`);
  return conn("provider", "connected", `Using ${i.provider}.`, at);
}

export function embeddingsConnection(i: {
  choice: EmbeddingProviderChoice | undefined;
  provider: EmbeddingProvider | null;
  probeOk: boolean; // Ollama's test embedding
  storedModels: string[]; // one entry per embedded note
  lastActivity: string | null;
}): Connection {
  const at = { lastActivity: i.lastActivity };
  const stored = i.storedModels.length;
  if (i.choice === "none" || (i.provider === null && i.choice === undefined && stored === 0)) {
    return conn("embeddings", "not-set-up", "Search uses keywords only, which is a supported mode.", { ...at, fix: "vir embed --setup" });
  }
  if (i.provider === null) {
    const have = stored > 0 ? `${count(stored, "note")} ${stored === 1 ? "has" : "have"} vectors, but ` : "";
    const ollama = i.choice === "ollama" || i.storedModels.includes(EMBED_MODEL);
    const why = ollama ? "Ollama isn't answering" : "the local model isn't installed";
    const detail = `${have}${why}. Search is using keywords only.`;
    return conn("embeddings", "broken", detail[0]!.toUpperCase() + detail.slice(1), {
      ...at,
      fix: ollama ? "ollama serve" : "vir embed --setup",
    });
  }
  if (i.provider.name === "ollama" && !i.probeOk) {
    return conn("embeddings", "broken", "Ollama answers, but its test embedding failed.", { ...at, fix: `ollama pull ${EMBED_MODEL}` });
  }
  const model = i.provider.modelName;
  const other = i.storedModels.filter((m) => m !== model).length;
  if (other > 0) {
    return conn("embeddings", "broken", `${other} of ${count(stored, "note")} were embedded with another model, so search skips them.`, { ...at, fix: "vir embed --force" });
  }
  return conn("embeddings", "connected", `${count(stored, "note")} embedded with ${model}.`, at);
}

export function runsConnection(
  ds: DaemonStatus,
  lastRun: string | null,
  cadenceHours: number,
  now: Date,
): Connection {
  const at = { lastActivity: lastRun };
  const install = { ...at, fix: "vir schedule install" };
  if (!ds.installed) return conn("runs", "not-set-up", "vir only runs when you start it.", install);
  if (!ds.active) return conn("runs", "broken", `Installed through ${ds.method}, but stopped.`, install);
  const every = `every ${count(cadenceHours, "hour").replace(/^1 /, "")}`;
  if (lastRun === null) return conn("runs", "unknown", `Scheduled ${every}. No run yet.`);
  if (classifyDaemonHealth(true, lastRun, cadenceHours, now) !== "ok") {
    return conn("runs", "broken", `Scheduled ${every}, but the last run is overdue.`, install);
  }
  if (ds.staleLabel !== null) return conn("runs", "connected", `Runs ${every}, under a name from an older vir.`, install);
  return conn("runs", "connected", `Runs ${every}, through ${ds.method}.`, at);
}

export function vaultConnection(path: string, writable: boolean, newestNote: string | null): Connection {
  return writable
    ? conn("vault", "connected", `${path} is writable.`, { lastActivity: newestNote })
    : conn("vault", "broken", `${path} is missing or can't be written to.`, { lastActivity: newestNote, fix: "vir init" });
}

function projectRows(cfg: Config, db: StateDb | null, stats: KnowledgeStats | null, now: Date): DashboardProject[] {
  const report = gatherProjectsReport(cfg, db?.listSessionMeta() ?? []);
  const sources = buildSources(cfg);
  const notes = new Map(Object.entries(stats?.byProject ?? {}));
  const rows = report.map((r): DashboardProject => {
    let atRisk = 0;
    let overdue = 0;
    if (r.decision === "undecided") {
      for (const path of r.pendingPaths) {
        const retention = resolveSource(sources, path).retentionDays;
        if (retention === null) continue;
        let days: number;
        try {
          days = (now.getTime() - statSync(path).mtimeMs) / DAY_MS;
        } catch {
          continue; // deleted since the scan
        }
        if (days > retention) overdue += 1;
        else if (days > retention - AT_RISK_DAYS) atRisk += 1;
      }
    }
    const n = notes.get(r.name);
    notes.delete(r.name);
    return {
      name: r.name,
      decision: r.decision,
      notes: n?.total ?? 0,
      lastNote: n?.lastSeen || null,
      sessions: r.sessions,
      pending: r.pending,
      atRisk,
      overdue,
    };
  });
  for (const [name, n] of notes) {
    rows.push({
      name,
      decision: projectDecision(name, cfg.projects) ?? "undecided",
      notes: n.total,
      lastNote: n.lastSeen || null,
      sessions: 0,
      pending: 0,
      atRisk: 0,
      overdue: 0,
    });
  }
  return rows;
}

function noteRows(db: StateDb | null, now: Date): Extract<DashboardData["notes"], { ok: true }>["data"] {
  const all = (db?.listDistilled() ?? []).sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  return {
    total: all.length,
    last7Days: all.filter((n) => (n.startedAt ?? "") >= weekAgo).length,
    latest: all.slice(0, LIST_LENGTH).map((n) => ({
      title: n.topic,
      category: n.category,
      project: n.project,
      date: n.startedAt,
    })),
  };
}

function section<T>(read: () => T, error: string | null = null): Section<T> {
  try {
    return { ok: true, data: read() };
  } catch (err) {
    return { ok: false, error: error ?? errorText(err) };
  }
}

// Read-only: runs vir's free checks. Never calls a model, never creates or
// migrates the database, never rewrites the config.
export async function gatherDashboard(now: Date = new Date(), probes: Probes = REAL_PROBES): Promise<DashboardData> {
  // Started first: it takes seconds, and the scans below don't wait for it.
  const registration = probes.mcp();
  registration.catch(() => undefined); // reported by the mcp row
  // Any answer but "not-registered" already proves Claude Code is installed.
  const claudeFound = async (): Promise<boolean> =>
    (await registration.catch(() => "not-registered")) !== "not-registered" || probes.claudeAvailable();

  const { cfg } = checkConfig();
  let db: StateDb | null = null;
  let dbBroken = false;
  if (existsSync(STATE_PATH)) {
    try {
      db = new StateDb(STATE_PATH, { readonly: true });
      db.listSessionMeta();
    } catch {
      db?.close();
      db = null;
      dbBroken = true;
    }
  }
  try {
    const needDb = (): void => {
      if (dbBroken) throw new Error(DB_ERROR);
    };
    const log = readQueryLog();
    const lastQuery = (match: (q: (typeof log)[number]) => boolean): string | null => log.findLast(match)?.ts ?? null;
    const marker = readPreflightFailure();
    const lastRun = lastPollAt();
    const notes = section(() => {
      needDb();
      return noteRows(db, now);
    }, DB_ERROR);

    const projects: DashboardData["projects"] = dbBroken
      ? { ok: false, error: DB_ERROR }
      : section(() => (cfg === null ? [] : projectRows(cfg, db, db?.getStats() ?? null, now)));

    const check = async (id: ConnectionId, run: () => Connection | Promise<Connection>): Promise<Connection> => {
      try {
        return await run();
      } catch (err) {
        return conn(id, "unknown", `The check failed: ${errorText(err)}`);
      }
    };
    const withConfig = (id: ConnectionId, run: (c: Config) => Connection | Promise<Connection>): Promise<Connection> =>
      check(id, () => (cfg === null ? conn(id, "unknown", "vir checks this once it has a working config.") : run(cfg)));
    const source = (id: "claude" | "codex", dir: string | undefined): Connection =>
      sourceConnection({
        id,
        dir,
        folder: dir === undefined ? null : transcriptFolder(dir),
        fallback:
          dir === undefined
            ? transcriptFolder(join(homedir(), ...DEFAULT_SOURCE_DIRS[id === "claude" ? "claude-code" : "codex"]))
            : null,
      });

    const connections = [
      await withConfig("claude", (c) => source("claude", c.claudeProjectsDir)),
      await withConfig("codex", (c) => source("codex", c.codexSessionsDir)),
      await check("runs", async () => {
        const ds = await probes.daemon();
        return runsConnection(ds, lastRun, ds.cadenceHours ?? cfg?.cadenceHours ?? 3, now);
      }),
      await withConfig("provider", async (c) =>
        providerConnection({
          provider: c.provider,
          cliFound: c.provider !== "claude-cli" || (await claudeFound()),
          codexLogin: c.provider === "codex-cli" ? probes.codexLogin() : null,
          marker,
          lastCall: readCostLog().findLast((r) => r.provider === c.provider)?.ts ?? null,
        }),
      ),
      await withConfig("vault", (c) =>
        vaultConnection(
          collapseHome(c.vaultPath),
          checkVaultPath(c).status === "ok",
          notes.ok ? (notes.data.latest[0]?.date ?? null) : null,
        ),
      ),
      await withConfig("embeddings", async (c) => {
        const provider = await probes.embedding(c.embeddingProvider);
        needDb();
        return embeddingsConnection({
          choice: c.embeddingProvider,
          provider,
          probeOk: provider?.name !== "ollama" || (await probes.embedProbe()) !== null,
          storedModels: (db?.getEmbeddings(join(c.vaultPath, c.outputDir)) ?? []).map((r) => r.embeddingModel),
          lastActivity: lastQuery((q) => q.method === "embedding"),
        });
      }),
      await check("mcp", async () => {
        return mcpConnection(await registration, await claudeFound(), lastQuery((q) => q.source === "mcp"));
      }),
    ];

    return {
      generatedAt: now.toISOString(),
      version: readVirVersion(),
      config: cfg !== null ? "valid" : existsSync(CONFIG_PATH) ? "invalid" : "missing",
      connections,
      projects,
      lastRun: {
        at: lastRun,
        failure: marker === null ? null : safeText(marker.message, ERROR_MAX_CHARS),
        lastProcessed: db?.stats().lastRun ?? null,
      },
      notes,
      failures: checkDistillFailures()?.detail ?? null,
      queries:
        cfg?.logQueries === false
          ? "off"
          : section(() =>
              cfg === null
                ? []
                : log
                    .slice(-LIST_LENGTH)
                    .reverse()
                    .map((q) => ({ at: q.ts, source: q.source, hits: q.hits.length, text: safeText(q.query, QUERY_MAX_CHARS) })),
            ),
    };
  } finally {
    db?.close();
  }
}
