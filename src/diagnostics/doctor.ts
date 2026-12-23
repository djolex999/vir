/**
 * `vir doctor` — runs every common install/config check and prints a table.
 *
 * Each check returns a CheckResult; the runner records it, renders a row, and
 * tallies pass/warn/fail. Required failures set process.exitCode = 1; warnings
 * (Ollama down, daemon not installed, fresh DB, missing claude CLI) never fail
 * the run — they're advisory states for a perfectly usable install.
 */
import Database from "better-sqlite3";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CONFIG_PATH,
  ConfigSchema,
  DAEMON_LOG_PATH,
  STATE_PATH,
  expandHome,
  type Config,
} from "../config.js";
import {
  callLLM,
  maybeAnthropicClient,
  normalizeModelName,
} from "../pipeline/distiller.js";
import { status as daemonStatus } from "../daemon/index.js";
import {
  EMBED_MODEL,
  isOllamaAvailable,
  probeEmbedding,
} from "../search/embedder.js";
import { resolveEmbeddingProvider } from "../search/provider.js";
import {
  QUERY_LOG_FAIL_MARKER_PATH,
  QUERY_LOG_PATH,
} from "../search/queryLog.js";
import { CLAUDE_CLI_LIMIT_MARKER_PATH } from "../pipeline/claudeCli.js";
import { resolvePricing } from "../cost/pricing.js";
import { isClaudeAvailable, isInstalled } from "../mcp/install.js";
import { gatherProjectsReport } from "../cli/projects.js";
import { compressedWarning, transcriptFile, transcriptReadable, ZST } from "../pipeline/transcriptFile.js";
import { StateDb } from "../state/db.js";
import { KEEP_RATE_DAYS, keepRateCheck } from "./keepRate.js";
import { distillFailureCheck } from "./distillFailures.js";
import {
  preflightFailureCheck,
  readPreflightFailure,
} from "./preflightFailure.js";
import { buildDoctorResult } from "../output/json.js";
import * as ui from "../ui/display.js";
import {
  notifierPermission,
  type NotifierPermission,
} from "../ui/macNotifier.js";
import { isSubscriptionProvider, resolveBin } from "../pipeline/subscription.js";
import { buildSources, resolveSource } from "../sources/registry.js";

interface CheckResult {
  status: ui.CheckStatus;
  label: string;
  detail?: string;
}

const ok = (label: string, detail?: string): CheckResult => ({
  status: "ok",
  label,
  detail,
});
const warn = (label: string, detail?: string): CheckResult => ({
  status: "warn",
  label,
  detail,
});
const fail = (label: string, detail?: string): CheckResult => ({
  status: "fail",
  label,
  detail,
});

export function collapseHome(p: string): string {
  const h = homedir();
  return p.startsWith(h) ? "~" + p.slice(h.length) : p;
}

function truncate(s: string, max = 90): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

// Reject after `ms` so a hung network never wedges the API-key probe.
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms),
    ),
  ]);
}

// ── 1. config ────────────────────────────────────────────────────────────────
export function checkConfig(): { result: CheckResult; cfg: Config | null } {
  if (!existsSync(CONFIG_PATH)) {
    return { result: fail("config", "missing — run vir init"), cfg: null };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    return {
      result: fail("config", `invalid JSON — ${(err as Error).message}`),
      cfg: null,
    };
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? `${issue.path.join(".") || "config"}: ${issue.message}` : "validation failed";
    return { result: fail("config", where), cfg: null };
  }
  const cfg: Config = {
    ...parsed.data,
    vaultPath: expandHome(parsed.data.vaultPath),
    ...(parsed.data.claudeProjectsDir
      ? { claudeProjectsDir: expandHome(parsed.data.claudeProjectsDir) }
      : {}),
    ...(parsed.data.codexSessionsDir
      ? { codexSessionsDir: expandHome(parsed.data.codexSessionsDir) }
      : {}),
  };
  return {
    result: ok("config", `${collapseHome(CONFIG_PATH)} (valid)`),
    cfg,
  };
}

// ── 2. api key / provider auth ──────────────────────────────────────────────
// codex-cli: `codex login status` instead of a ping — a codex exec call costs
// ~19k tokens of harness preamble, too much for a health check.
export interface CodexLoginStatus {
  code: number | null;
  stdout: string;
  // A spawn failure other than "not installed" (timeout, crash).
  error?: string;
}

export function codexLoginStatus(): CodexLoginStatus | null {
  const r = spawnSync(resolveBin("codex"), ["login", "status"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
  return {
    code: r.status,
    stdout: `${r.stdout ?? ""}${r.stderr ?? ""}`,
    ...(r.error ? { error: r.error.message } : {}),
  };
}

export function codexLoginCheck(r: CodexLoginStatus | null): CheckResult {
  if (r === null) {
    return fail("provider auth", "codex CLI not found — install @openai/codex or switch provider");
  }
  if (r.error !== undefined) {
    return fail("provider auth", `codex-cli · \`codex login status\` failed: ${truncate(r.error)}`);
  }
  if (r.code === 0 && /^Logged in/m.test(r.stdout)) {
    return ok(
      "provider auth",
      "codex-cli · logged in (experimental — distills consume your Codex limits)",
    );
  }
  return fail("provider auth", "codex-cli · not logged in — run `codex login`");
}

async function checkApiKey(cfg: Config): Promise<CheckResult> {
  const provider = cfg.provider;
  if (provider === "claude-cli") {
    // Keyless by design — the check is: claude on PATH, and a live one-word
    // ping through the same callLLM path distills use. Reuses isClaudeAvailable
    // (the existing CLI detector), never a second detection scheme.
    if (!(await isClaudeAvailable())) {
      return fail(
        "provider auth",
        "claude CLI not found — install Claude Code or switch provider",
      );
    }
    try {
      await withTimeout(
        callLLM(cfg, null, {
          prompt: "ping",
          model: normalizeModelName(cfg.models.classify, provider),
          maxTokens: 5,
        }),
        // CLI cold start + model call runs ~6s; give it real headroom.
        30_000,
      );
      return ok(
        "provider auth",
        "claude-cli · authenticated (subscription — distills consume your Claude Code limits)",
      );
    } catch (err) {
      return fail("provider auth", `claude-cli · ${truncate((err as Error).message)}`);
    }
  }
  if (provider === "codex-cli") return codexLoginCheck(codexLoginStatus());
  if (provider === "anthropic") {
    const key = cfg.anthropicApiKey ?? "";
    if (!key.startsWith("sk-ant-")) {
      return fail("api key", "Anthropic key should start with sk-ant-");
    }
  } else {
    const key = cfg.kieApiKey ?? "";
    if (key.length <= 10) {
      return fail("api key", "Kie key looks too short (≤ 10 chars)");
    }
  }
  try {
    const client = maybeAnthropicClient(cfg);
    await withTimeout(
      callLLM(cfg, client, {
        prompt: "ping",
        model: normalizeModelName(cfg.models.classify, provider),
        maxTokens: 5,
      }),
      15_000,
    );
    return ok("api key", `${provider} · authenticated`);
  } catch (err) {
    return fail("api key", `${provider} · ${truncate((err as Error).message)}`);
  }
}

// ── 2b. last run's provider preflight ────────────────────────────────────────
// Separate from provider auth on purpose: that row pings from the user's shell,
// while this one reports what the last run actually saw, and the daemon runs
// under launchd with its own environment.
// Exported for tests. A configured model with no price on the active provider
// is logged as unknown spend (never $0): say so before the money is spent, and
// point at the config escape hatch. Subscription (claude-cli) has no prices.
export function pricedModelsCheck(cfg: Config): CheckResult | null {
  const provider = cfg.provider;
  if (isSubscriptionProvider(provider)) return null;
  const configured = [
    cfg.models.classify,
    cfg.models.distill,
    ...(cfg.models.distillFast ? [cfg.models.distillFast] : []),
  ];
  const unpriced = configured
    .map((m) => normalizeModelName(m, provider))
    .filter(
      (m) => resolvePricing(provider, m, cfg.pricing, cfg.kieTopUpTier) === null,
    );
  if (unpriced.length === 0) return ok("model prices", `all priced for ${provider}`);
  return warn(
    "model prices",
    `no ${provider} price for ${[...new Set(unpriced)].join(", ")} — vir cost will count these calls as unpriced; add them under pricing.${provider} in config.json`,
  );
}

function checkProviderPreflight(): CheckResult | null {
  return preflightFailureCheck(readPreflightFailure(), Date.now());
}

// ── 3. vault path ─────────────────────────────────────────────────────────────
export function checkVaultPath(cfg: Config): CheckResult {
  const p = cfg.vaultPath;
  if (!existsSync(p)) return fail("vault path", `${collapseHome(p)} — missing`);
  if (!statSync(p).isDirectory()) {
    return fail("vault path", `${collapseHome(p)} — not a directory`);
  }
  try {
    accessSync(p, constants.W_OK);
  } catch {
    return fail("vault path", `${collapseHome(p)} — not writable`);
  }
  return ok("vault path", `${collapseHome(p)} (writable)`);
}

// ── 4. output directory ───────────────────────────────────────────────────────
// A diagnostic must not mutate the user's filesystem: just inspect the path.
// (The previous implementation constructed a VaultWriter, which created the
// category dirs as a side effect.)
function checkOutputDir(cfg: Config): CheckResult {
  const dir = join(cfg.vaultPath, cfg.outputDir);
  if (!existsSync(dir)) {
    return warn("output directory", "will be created on first run");
  }
  let count = 0;
  try {
    count = readdirSync(dir, { recursive: true }).filter(
      (f) => typeof f === "string" && f.endsWith(".md"),
    ).length;
  } catch {
    // unreadable dir — report it exists but couldn't be counted
    return warn("output directory", `${collapseHome(dir)} — not readable`);
  }
  return ok("output directory", `${count} note${count === 1 ? "" : "s"}`);
}

// ── 5. agent sessions ───────────────────────────────────────────────────
function countJsonl(dir: string): number {
  let n = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countJsonl(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) n += 1;
    else if (entry.name.endsWith(`.jsonl${ZST}`) && !existsSync(full.slice(0, -ZST.length))) n += 1;
  }
  return n;
}

// One check per configured source; an unconfigured agent gets none.
export function sessionChecks(
  cfg: Pick<Config, "claudeProjectsDir" | "codexSessionsDir">,
  zstd?: boolean,
): CheckResult[] {
  const dirs: Array<[string, string | undefined]> = [
    ["Claude Code sessions", cfg.claudeProjectsDir],
    ["Codex sessions", cfg.codexSessionsDir],
  ];
  return dirs.flatMap(([label, dir]) => {
    if (dir === undefined) return [];
    if (!existsSync(dir)) return [fail(label, `${collapseHome(dir)} — directory not found`)];
    const unread = dir === cfg.codexSessionsDir ? compressedWarning(dir, zstd) : null;
    if (unread !== null) return [warn(label, unread)];
    const n = countJsonl(dir);
    return [n === 0 ? warn(label, "no sessions found yet") : ok(label, `${n} JSONL files found`)];
  });
}

// ── 5b. project decisions ─────────────────────────────────────────────────────
// Undecided projects are a spend decision with a DEADLINE: Claude Code prunes
// transcripts at ~30 days, so a session that pends long enough is gone before
// anyone decides. Exported + pure for tests.
export function pendingProjectsCheck(
  pendingSessions: number,
  pendingProjects: number,
  oldestPendingMtimeIso: string | null,
  now: number,
  // Shortest retention among the sources holding pending sessions; null when
  // none of them prunes (Codex), so there is no deadline to warn about.
  retentionDays: number | null = 30,
): CheckResult {
  if (pendingSessions === 0) {
    return ok("project decisions", "all projects decided");
  }
  let age = "";
  if (oldestPendingMtimeIso !== null) {
    const days = Math.floor(
      (now - Date.parse(oldestPendingMtimeIso)) / 86_400_000,
    );
    if (Number.isFinite(days) && days >= 0) {
      age = ` · oldest transcript ${days}d old`;
    }
  }
  return warn(
    "project decisions",
    `${pendingSessions} session(s) in ${pendingProjects} undecided project(s)${age} — ` +
      (retentionDays === null
        ? "run vir projects"
        : `Claude Code prunes transcripts at ~${retentionDays} days, so undecided means lost; run vir projects`),
  );
}

// Informational: how many SDK-launched agent transcripts the filter has
// skipped, by entrypoint. Always ok — this is the filter working as
// configured, not a problem state.
export function agentTranscriptsCheck(
  byEntrypoint: Record<string, number>,
): CheckResult {
  const entries = Object.entries(byEntrypoint);
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (total === 0) return ok("agent transcripts", "none skipped");
  const eps = entries
    .sort((a, b) => b[1] - a[1])
    .map(([ep, n]) => `${ep} (${n})`)
    .join(", ");
  return ok("agent transcripts", `${total} skipped · entrypoints: ${eps}`);
}

function checkAgentTranscripts(): CheckResult {
  if (!existsSync(STATE_PATH)) return agentTranscriptsCheck({});
  let db: StateDb | null = null;
  try {
    db = new StateDb(STATE_PATH, { readonly: true });
    return agentTranscriptsCheck(db.countAgentEntrypoints());
  } catch (err) {
    return agentTranscriptsCheck({});
  } finally {
    db?.close();
  }
}

function checkPendingProjects(cfg: Config): CheckResult {
  try {
    const rows = gatherProjectsReport(cfg);
    const pendingRows = rows.filter((r) => r.pending > 0);
    const pendingSessions = pendingRows.reduce((s, r) => s + r.pending, 0);
    const sources = buildSources(cfg);
    let oldest: string | null = null;
    let retention: number | null = null;
    for (const r of pendingRows) {
      for (const p of r.pendingPaths) {
        const days = resolveSource(sources, p).retentionDays;
        if (days !== null && (retention === null || days < retention)) retention = days;
        try {
          const iso = statSync(transcriptFile(p)).mtime.toISOString();
          if (oldest === null || iso < oldest) oldest = iso;
        } catch {
          // unreadable transcript — age just stays unknown
        }
      }
    }
    return pendingProjectsCheck(
      pendingSessions,
      pendingRows.length,
      oldest,
      Date.now(),
      retention,
    );
  } catch (err) {
    return warn("project decisions", truncate((err as Error).message));
  }
}

// ── 6. sqlite database ────────────────────────────────────────────────────────
const EXPECTED_COLUMNS = [
  "path",
  "hash",
  "content",
  "category",
  "topic",
  "project",
  "confidence",
  "started_at",
  "embedding",
  "archived",
];

function checkDatabase(): CheckResult {
  if (!existsSync(STATE_PATH)) {
    return warn("sqlite database", "missing — will be created on first run");
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(STATE_PATH, { readonly: true, fileMustExist: true });
    const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{
      name: string;
    }>;
    const names = new Set(cols.map((c) => c.name));
    if (names.size === 0) {
      return fail("sqlite database", "sessions table missing — run vir run");
    }
    const missing = EXPECTED_COLUMNS.filter((c) => !names.has(c));
    if (missing.length > 0) {
      return fail("sqlite database", `migration needed (missing: ${missing.join(", ")})`);
    }
    return ok("sqlite database", `${collapseHome(STATE_PATH)}`);
  } catch (err) {
    return fail("sqlite database", truncate((err as Error).message));
  } finally {
    db?.close();
  }
}

// ── 7. daemon ─────────────────────────────────────────────────────────────────
// Exported for tests. "Not installed" and "installed but down" demand
// different actions (install vs investigate), so they must not collapse into
// one verdict — and installed-but-inactive must never read ok.
export function daemonCheck(
  installed: boolean,
  active: boolean,
  method: string | null,
  cadenceHours: number | null,
  staleLabel: string | null = null,
): CheckResult {
  if (!installed) {
    return warn("daemon", "not installed — run vir schedule install");
  }
  // A pre-rename label is a real install (never "not installed") but needs
  // migration before it drifts from the shipped plist.
  if (staleLabel !== null) {
    return warn(
      "daemon",
      `running under old label ${staleLabel} — run vir schedule install to migrate`,
    );
  }
  const cadence = cadenceHours !== null ? ` · every ${cadenceHours}h` : "";
  if (!active) {
    return warn(
      "daemon",
      `installed but not running (${method ?? "unknown"}${cadence}) — check vir schedule status`,
    );
  }
  return ok("daemon", `${method ?? "unknown"} · active${cadence}`);
}

async function checkDaemon(cfg: Config | null): Promise<CheckResult> {
  const ds = await daemonStatus();
  return daemonCheck(
    ds.installed,
    ds.active,
    ds.method ?? null,
    ds.cadenceHours ?? cfg?.cadenceHours ?? null,
    ds.staleLabel,
  );
}

// ── 7b. backup freshness (only when a backup job is configured) ──────────────
// ~/.vir/backup.sh stamps ~/.vir/backup.last (ISO UTC) on every successful
// push. 354 distilled sessions exist ONLY in the DB (source transcripts aged
// out), so a silently-dead backup job is real data-loss exposure — warn past
// the threshold. Exported + parameterized for tests.
export const BACKUP_STALE_MS = 48 * 3600 * 1000;

export interface BackupState {
  configured: boolean;
  /** raw ~/.vir/backup.last — "<iso>" (legacy) or "<iso> manual|scheduled" */
  last: string | null;
  /** raw ~/.vir/backup.last.scheduled — written only by scheduled runs */
  lastScheduled: string | null;
  /** last "FAIL:" line from ~/.vir/backup.log, verbatim */
  lastFail: string | null;
}

// A stamp is "<iso>" or "<iso> <trigger>". Legacy bare-ISO stamps predate the
// trigger field and were overwhelmingly the nightly job — treating them as
// manual would false-warn every upgraded install until its next scheduled run.
function parseStamp(raw: string | null): { at: number; trigger: string } | null {
  if (raw === null) return null;
  const [iso, trigger = "scheduled"] = raw.trim().split(/\s+/);
  const at = Date.parse(iso ?? "");
  if (Number.isNaN(at)) return null;
  return { at, trigger };
}

// Timestamp of a backup.log line like "[<iso>] FAIL: sqlite dump".
function parseFailTime(line: string | null): number | null {
  const iso = line?.match(/^\[([^\]]+)\]/)?.[1];
  if (iso === undefined) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : at;
}

// Only a SCHEDULED success within 48h reads healthy: a manual run proves the
// script works, not that the launchd job runs, so it must never silence the
// warning. And a FAIL that post-dates the last scheduled success is surfaced
// verbatim — a job that fails loudly every night into a log nobody reads is
// still a silent failure.
export function backupCheck(s: BackupState, now: number): CheckResult | null {
  // No backup job configured — not an error state, just not this install's
  // setup; emit no row rather than nag every vanilla install.
  if (!s.configured) return null;

  const last = parseStamp(s.last);
  const scheduled =
    parseStamp(s.lastScheduled) ??
    (last !== null && last.trigger !== "manual" ? last : null);
  const failNote = s.lastFail === null ? "" : `\nlast failure: ${s.lastFail}`;
  const manualNote =
    last !== null && last.trigger === "manual"
      ? `\nmanual run ${ageH(last.at, now)}h ago proves the script, not the job`
      : "";

  if (scheduled === null) {
    if (s.last !== null && last === null) {
      return warn("backup", "backup.last is unreadable — run ~/.vir/backup.sh");
    }
    return warn(
      "backup",
      `scheduled job has never succeeded — check ~/.vir/backup.log${manualNote}${failNote}`,
    );
  }
  if (now - scheduled.at > BACKUP_STALE_MS) {
    return warn(
      "backup",
      `last scheduled success ${ageH(scheduled.at, now)}h ago (> 48h) — check ~/.vir/backup.log${manualNote}${failNote}`,
    );
  }
  const failAt = parseFailTime(s.lastFail);
  if (failAt !== null && failAt > scheduled.at) {
    return warn(
      "backup",
      `a run failed after the last scheduled success${failNote}`,
    );
  }
  return ok("backup", `last scheduled success ${ageH(scheduled.at, now)}h ago`);
}

function ageH(at: number, now: number): number {
  return Math.round((now - at) / 3600000);
}

function readTrimmed(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function lastFailLine(logPath: string): string | null {
  try {
    const lines = readFileSync(logPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line !== undefined && line.includes("FAIL: ")) return line.trim();
    }
  } catch {
    // no log yet
  }
  return null;
}

function checkBackup(): CheckResult | null {
  const virDir = join(homedir(), ".vir");
  return backupCheck(
    {
      configured: existsSync(join(virDir, "backup.sh")),
      last: readTrimmed(join(virDir, "backup.last")),
      lastScheduled: readTrimmed(join(virDir, "backup.last.scheduled")),
      lastFail: lastFailLine(join(virDir, "backup.log")),
    },
    Date.now(),
  );
}

// ── 7c. pruned notes ──────────────────────────────────────────────────────────
// `vir prune` demotes notes into `.rejected/` rather than deleting them, so
// without a report the vault quietly shrinks with nothing saying why or how to
// undo it. Null when nothing is pruned — doctor should not grow a row for a
// feature the user has not used. Human table ONLY, never doctor --json (the
// 8-field VirDoctorResult is a cross-repo contract).
// Reads the failure rows and resolves recoverability against the filesystem:
// `vir reconcile` can only retry a session whose transcript still exists.
export function checkDistillFailures(): CheckResult | null {
  let db: StateDb | null = null;
  try {
    db = new StateDb(STATE_PATH, { readonly: true });
    const rows = db.listDistillFailures();
    if (rows.length === 0) return null;
    let recoverable = 0;
    let lastFailureAt: string | null = null;
    const byDay = new Map<string, number>();
    for (const r of rows) {
      if (transcriptReadable(r.path)) recoverable += 1;
      const day = (r.processed_at ?? "").slice(0, 10);
      if (day.length === 10) byDay.set(day, (byDay.get(day) ?? 0) + 1);
      if (lastFailureAt === null || r.processed_at > lastFailureAt) {
        lastFailureAt = r.processed_at;
      }
    }
    let worstDay: { date: string; count: number } | null = null;
    for (const [date, count] of byDay) {
      if (worstDay === null || count > worstDay.count) worstDay = { date, count };
    }
    const r = distillFailureCheck(
      { total: rows.length, recoverable, lastFailureAt, worstDay },
      Date.now(),
    );
    return r === null ? null : { status: r.status, label: r.label, detail: r.detail };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function checkKeepRate(): CheckResult | null {
  let db: StateDb | null = null;
  try {
    db = new StateDb(STATE_PATH, { readonly: true });
    const since = new Date(Date.now() - KEEP_RATE_DAYS * 86_400_000).toISOString();
    return keepRateCheck(db.countKeepVerdicts(since));
  } catch {
    // No database yet, or one with an older schema: nothing to report.
    return null;
  } finally {
    db?.close();
  }
}

function checkPrunedNotes(): CheckResult | null {
  let db: StateDb | null = null;
  try {
    db = new StateDb(STATE_PATH, { readonly: true });
    return prunedNotesCheck(db.countPrunedByReason());
  } catch {
    // No DB yet, or an ancient one without the column. The database row above
    // already reports a missing DB; this check stays silent rather than
    // doubling the noise.
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function prunedNotesCheck(
  byReason: Record<string, number>,
): CheckResult | null {
  const entries = Object.entries(byReason).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return null;
  const total = entries.reduce((n, [, v]) => n + v, 0);
  const breakdown = entries.map(([r, n]) => `${r} ${n}`).join(", ");
  return ok(
    "pruned notes",
    `${total} demoted to .rejected/ (${breakdown}) — vir prune --restore to undo`,
  );
}

// ── 7b. query log ─────────────────────────────────────────────────────────────
// appendQueryLog is best-effort (a log failure must never fail a query), so
// the queries.failed marker is its only durable failure signal. Surface
// "queries are happening but the log isn't being written" here — a silent
// best-effort is a blind spot. Human table ONLY, never doctor --json.
const QUERY_LOG_FAIL_RECENT_MS = 7 * 86_400_000;

export interface QueryLogState {
  logQueries: boolean;
  lastWriteMs: number | null; // mtime of queries.jsonl
  lastFailMs: number | null; // mtime of the queries.failed marker
}

export function queryLogCheck(s: QueryLogState, now: number): CheckResult {
  if (!s.logQueries) return ok("query log", "disabled (logQueries: false)");
  const failedSinceLastWrite =
    s.lastFailMs !== null && (s.lastWriteMs === null || s.lastFailMs > s.lastWriteMs);
  // A stale marker with no writes since could just mean no queries at all —
  // only a RECENT failure proves queries are happening while the log isn't
  // being written.
  if (failedSinceLastWrite && now - s.lastFailMs! <= QUERY_LOG_FAIL_RECENT_MS) {
    return warn(
      "query log",
      `query log writes are failing (last failure ${ageH(s.lastFailMs!, now)}h ago) — queries run but ${collapseHome(QUERY_LOG_PATH)} is not being written`,
    );
  }
  if (s.lastWriteMs === null) return ok("query log", "no queries logged yet");
  return ok("query log", `last query ${ageH(s.lastWriteMs, now)}h ago`);
}

function checkQueryLog(cfg: Config | null): CheckResult {
  const mtime = (p: string): number | null => {
    try {
      return statSync(p).mtimeMs;
    } catch {
      return null;
    }
  };
  return queryLogCheck(
    {
      logQueries: cfg?.logQueries ?? true,
      lastWriteMs: mtime(QUERY_LOG_PATH),
      lastFailMs: mtime(QUERY_LOG_FAIL_MARKER_PATH),
    },
    Date.now(),
  );
}

// ── 7c. claude-cli limit pattern ─────────────────────────────────────────────
// The limit-detection regex is DOCS-SOURCED and unverified until a real limit
// hit stamps CLAUDE_CLI_LIMIT_MARKER_PATH. This row tells the user which state
// they're in — silence here would leave "is detection even real?" unanswerable.
// Human table only, never doctor --json. Pure; null when provider ≠ claude-cli.
export function claudeCliLimitPatternCheck(
  providerIsClaudeCli: boolean,
  markerLine: string | null,
): CheckResult | null {
  if (!providerIsClaudeCli) return null;
  if (markerLine === null) {
    return ok(
      "limit detection",
      "never matched yet — the rate-limit pattern is docs-sourced and unverified; first real hit will confirm it (evidence logs to daemon.log)",
    );
  }
  return ok("limit detection", `confirmed against a real limit hit: ${truncate(markerLine)}`);
}

function checkClaudeCliLimitPattern(cfg: Config | null): CheckResult | null {
  return claudeCliLimitPatternCheck(
    cfg?.provider === "claude-cli",
    readTrimmed(CLAUDE_CLI_LIMIT_MARKER_PATH),
  );
}

// ── 8. Ollama (optional) ──────────────────────────────────────────────────────
// Exported for tests: pure mapping from (reachability, probe result) to a
// verdict. probedModel is the result of a one-shot embed("ping") — a daemon
// that answers /api/tags while embed() fails must NOT read healthy, because
// that state silently downgrades every query to TF-IDF.
export function ollamaCheck(
  reachable: boolean,
  probedModel: string | null,
): CheckResult {
  if (!reachable) {
    return warn(
      "Ollama",
      "not running — semantic search will use TF-IDF fallback\ninstall: brew install ollama",
    );
  }
  if (probedModel === null) {
    return warn(
      "Ollama",
      `reachable but the embedding probe failed — semantic search will use TF-IDF fallback\ncheck: ollama pull ${EMBED_MODEL}`,
    );
  }
  return ok("Ollama", `running · embedding probe ok (${probedModel})`);
}

async function checkOllama(): Promise<CheckResult> {
  const reachable = await isOllamaAvailable();
  return ollamaCheck(reachable, reachable ? await probeEmbedding() : null);
}

// ── 8b. embedding provider ────────────────────────────────────────────────────
// Pure so the states are unit-testable. Human table ONLY — never serialized
// into doctor --json (the 8-field VirDoctorResult is a cross-repo contract).
export function embeddingProviderCheck(
  providerName: "ollama" | "local" | "none",
  model: string | null,
  dim: number | null,
  mismatched: number,
): CheckResult {
  if (providerName === "none") {
    return warn(
      "embedding provider",
      "none — search is keyword-only (TF-IDF), a supported mode\n" +
        "semantic search: `vir embed --setup` (fastembed, ~233 MB + ~128 MB model, 384d)\n" +
        "or install Ollama + nomic-embed-text (768d)",
    );
  }
  if (mismatched > 0) {
    return warn(
      "embedding provider",
      `${providerName} · ${model} (${dim}d) — but ${mismatched} note(s) are embedded under a different model\n` +
        "that is an unfinished migration: they are excluded from vector search\n" +
        "finish it: `vir embed --force`",
    );
  }
  return ok(
    "embedding provider",
    `${providerName} · ${model} (${dim}d) · all embedded notes match`,
  );
}

async function checkEmbeddingProvider(
  cfg: Config | null,
): Promise<CheckResult> {
  const provider = await resolveEmbeddingProvider(cfg?.embeddingProvider);
  if (!provider) return embeddingProviderCheck("none", null, null, 0);
  let mismatched = 0;
  if (cfg) {
    try {
      const db = new StateDb();
      const root = join(expandHome(cfg.vaultPath), cfg.outputDir);
      const rows = [
        ...db.getEmbeddings(root),
        ...db.getArticleEmbeddings(),
        ...db.getTopicEmbeddings(root, cfg.topicsDir),
        ...db.getPdfEmbeddings(),
        ...db.getMeetingEmbeddings(),
      ];
      mismatched = rows.filter(
        (r) => r.embeddingModel !== provider.modelName,
      ).length;
      db.close();
    } catch {
      // provenance count is best-effort; the provider report alone is useful
    }
  }
  return embeddingProviderCheck(
    provider.name,
    provider.modelName,
    provider.dimensions,
    mismatched,
  );
}

// ── desktop notifications (macOS) ─────────────────────────────────────────────
// null permission = the Vir.app helper is missing or failed to answer; notify()
// still works then, just through osascript's "Script Editor" banner.
export function notificationsCheck(
  permission: NotifierPermission | null,
): CheckResult {
  const label = "notifications";
  switch (permission) {
    case "allowed":
      return ok(label, "allowed for vir");
    case "undetermined":
      return warn(label, "not set up — run vir notifications to allow them");
    case "denied":
      return warn(
        label,
        "blocked — allow vir in System Settings → Notifications",
      );
    case null:
      return warn(label, "vir helper unavailable — using Script Editor banners");
  }
}

function checkNotifications(cfg: Config | null): CheckResult | null {
  if (process.platform !== "darwin" || !cfg?.notifications) return null;
  try {
    return notificationsCheck(notifierPermission());
  } catch {
    return notificationsCheck(null);
  }
}

// ── 9. Claude Code CLI ────────────────────────────────────────────────────────
async function checkClaudeCli(): Promise<{ result: CheckResult; available: boolean }> {
  const available = await isClaudeAvailable();
  if (available) return { result: ok("Claude Code CLI", "found"), available };
  return {
    result: warn(
      "Claude Code CLI",
      "not found — vir mcp install won't work until you install Claude Code",
    ),
    available,
  };
}

// ── 10. MCP registration ──────────────────────────────────────────────────────
async function checkMcp(): Promise<CheckResult> {
  const registered = await isInstalled();
  return registered
    ? ok("MCP registration", "registered ✓")
    : warn("MCP registration", "not registered — run vir mcp install");
}

export async function runDoctor(): Promise<void> {
  ui.header("doctor");
  ui.blank();
  ui.divider();

  const results: CheckResult[] = [];
  const record = (r: CheckResult): void => {
    results.push(r);
    ui.statusRow(r.status, r.label, r.detail);
  };

  const { result: configResult, cfg } = checkConfig();
  record(configResult);

  if (cfg) {
    record(await checkApiKey(cfg));
    const prices = pricedModelsCheck(cfg);
    if (prices) record(prices);
    const preflight = checkProviderPreflight();
    if (preflight) record(preflight);
    record(checkVaultPath(cfg));
    record(checkOutputDir(cfg));
    for (const c of sessionChecks(cfg)) record(c);
    record(checkPendingProjects(cfg));
    record(checkAgentTranscripts());
  } else {
    for (const label of [
      "api key",
      "vault path",
      "output directory",
      "Claude Code sessions",
      "project decisions",
    ]) {
      record(fail(label, "skipped — fix config first"));
    }
  }

  record(checkDatabase());
  record(await checkDaemon(cfg));
  const backup = checkBackup();
  if (backup) record(backup);
  record(checkQueryLog(cfg));
  const failures = checkDistillFailures();
  if (failures) record(failures);
  const keepRate = checkKeepRate();
  if (keepRate) record(keepRate);
  const pruned = checkPrunedNotes();
  if (pruned) record(pruned);
  const limitPattern = checkClaudeCliLimitPattern(cfg);
  if (limitPattern) record(limitPattern);
  const notifications = checkNotifications(cfg);
  if (notifications) record(notifications);

  record(await checkOllama());
  record(await checkEmbeddingProvider(cfg));

  const claude = await checkClaudeCli();
  record(claude.result);
  // MCP registration is meaningless without the claude CLI — skip it entirely.
  if (claude.available) record(await checkMcp());

  ui.divider();

  const passed = results.filter((r) => r.status === "ok").length;
  const warnings = results.filter((r) => r.status === "warn").length;
  const failed = results.filter((r) => r.status === "fail").length;

  const parts = [ui.success(`${passed} checks passed`)];
  if (warnings > 0) {
    parts.push(ui.warn(`${warnings} warning${warnings === 1 ? "" : "s"}`));
  }
  if (failed > 0) {
    parts.push(ui.errorColor(`${failed} failed`));
  }
  ui.line(parts.join(ui.dim(`  ${ui.BULLET}  `)));

  if (failed > 0) process.exitCode = 1;
}

// package.json sits one dir up from dist/doctor.js's parent — read it at runtime
// (rootDir is ./src, so it can't be imported) exactly like cli.ts does for
// --version. Resilient: any failure yields "unknown" rather than throwing.
function readVirVersion(): string {
  try {
    const pkgPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "package.json",
    );
    return (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string })
      .version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// The daemon writes a preflight line to ~/.vir/daemon.log on every pass, so its
// mtime is the truest "last poll" signal — distinct from the DB's last *distill*
// (most recent processed_at), which only advances when a session actually
// changed. Returns null when the daemon has never run.
export function lastPollAt(): string | null {
  try {
    return existsSync(DAEMON_LOG_PATH)
      ? statSync(DAEMON_LOG_PATH).mtime.toISOString()
      : null;
  } catch {
    return null;
  }
}

function lastDistillAt(): string | null {
  if (!existsSync(STATE_PATH)) return null;
  let db: StateDb | null = null;
  try {
    db = new StateDb(STATE_PATH, { readonly: true });
    return db.stats().lastRun;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function dbSizeMb(): number {
  try {
    if (!existsSync(STATE_PATH)) return 0;
    return Math.round((statSync(STATE_PATH).size / 1_048_576) * 100) / 100;
  } catch {
    return 0;
  }
}

/**
 * `vir doctor --json` — emits a single VirDoctorResult object to stdout and
 * always exits 0; health is expressed in the `daemon` field, not the exit code.
 * Platform detection (launchd/systemd/cron) is abstracted inside daemonStatus;
 * the JSON output stays platform-agnostic.
 */
export async function runDoctorJson(): Promise<void> {
  const { cfg } = checkConfig();
  const ds = await daemonStatus();
  const ollamaReachable = await isOllamaAvailable();
  // The wire `model` is a probe result: the model id only when a one-shot
  // embed("ping") succeeded, else null — never the constant echoed back.
  const ollamaModel = ollamaReachable ? await probeEmbedding() : null;

  const result = buildDoctorResult({
    daemonInstalled: ds.installed,
    lastPollAt: lastPollAt(),
    lastDistillAt: lastDistillAt(),
    dbSizeMb: dbSizeMb(),
    vaultPath: cfg?.vaultPath ?? "",
    configValid: cfg !== null,
    ollamaReachable,
    ollamaModel,
    cadenceHours: cfg?.cadenceHours ?? 3,
    version: readVirVersion(),
  });

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
