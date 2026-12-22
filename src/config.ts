import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const ConfigSchema = z
  .object({
    vaultPath: z.string().min(1),
    outputDir: z.string().min(1).default("vir"),
    // Vault subdirectory (inside outputDir) for `vir compose` topic pages.
    // Existing configs without this field get "topics" via the default.
    topicsDir: z.string().min(1).default("topics"),
    // Session sources: at least one is required (superRefine below). Absent =
    // that agent's ingestion is disabled, like articlesDir.
    claudeProjectsDir: z.string().min(1).optional(),
    codexSessionsDir: z.string().min(1).optional(),
    cadenceHours: z.number().positive().default(3),
    // "claude-cli" shells out to the user's Claude Code CLI (subscription
    // path, zero credential, consumes Claude Code usage limits). It is an
    // OPTION in this release — anthropic stays the default for new and
    // existing installs until claude-cli has real mileage. "codex-cli" is the
    // same idea over `codex exec` (ChatGPT login) — experimental.
    provider: z
      .enum(["anthropic", "kie", "claude-cli", "codex-cli"])
      .default("anthropic"),
    anthropicApiKey: z.string().optional(),
    kieApiKey: z.string().optional(),
    // Kie top-up tier. High-tier top-ups grant +10% bonus credits, so effective
    // pricing is ~10% below posted — applied as a 0.9× multiplier at computeCost
    // (the posted rates in pricing.ts stay canonical for standard-tier users).
    // Backward-compatible: unset → "standard" → no change.
    kieTopUpTier: z.enum(["standard", "high"]).default("standard"),
    filterThreshold: z.number().min(0).max(1).default(0.4),
    // Per-project distillation decisions, keyed by decoded project name.
    // Three-state by design: absent from the map = UNDECIDED (a real, visible
    // state — never an implicit include or exclude). Existing configs without
    // the key migrate to {} via the default, i.e. everything undecided, so
    // upgrading forces a triage pass instead of silently auto-including.
    projects: z
      .record(z.string(), z.enum(["include", "exclude"]))
      .default({}),
    // Desktop notifications (macOS osascript / Linux notify-send), e.g. the
    // "N projects awaiting decision" nudge from the daemon path.
    notifications: z.boolean().default(true),
    // Nested workflow (wf_*) and main-loop Agent-tool sidechain transcripts
    // are agent-internal execution, not user decisions — distilling them
    // pollutes the vault with worker-output payloads (the serbeval clitics
    // notes). One knob covers both categories; they stay separately countable
    // via their distinct skip reasons. Default exclude — the evidence said
    // they're categorically not durable knowledge.
    workflowTranscripts: z.enum(["exclude", "include"]).default("exclude"),
    // SDK-launched agent transcripts stored at the project TOP level (review/
    // verify harness agents — first user line's entrypoint starts with "sdk").
    // Separate knob from workflowTranscripts: different detection (launch
    // signature vs path), different population (they dominate top-level
    // volume), independently reversible. New installs decide this at vir init;
    // existing installs get exclude via the default, with a run-time notice.
    agentTranscripts: z.enum(["exclude", "include"]).default("exclude"),
    // Path to the raw/ directory of web articles (e.g. Obsidian Web Clipper
    // output). Optional — when unset, article ingestion is skipped entirely
    // and existing session-only configs keep working unchanged.
    articlesDir: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Path to raw/ directory for web articles. Optional. If unset, article ingestion is disabled.",
      ),
    // Whether to distill articles alongside Claude Code sessions. Only takes
    // effect when articlesDir is set.
    distillArticles: z
      .boolean()
      .default(true)
      .describe(
        "Whether to distill articles in addition to Claude Code sessions.",
      ),
    // Path to a directory of PDFs / papers to ingest. Optional — when unset, PDF
    // ingestion is skipped entirely and existing configs keep working unchanged
    // (the third input source, mirroring articlesDir).
    pdfsDir: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Path to a directory of PDFs/papers. Optional. If unset, PDF ingestion is disabled.",
      ),
    // Whether to distill PDFs alongside sessions/articles. Only takes effect
    // when pdfsDir is set.
    distillPdfs: z
      .boolean()
      .default(true)
      .describe("Whether to distill PDFs in addition to sessions and articles."),
    // How aggressively large tool outputs are stripped before distillation.
    // Existing configs without this field get 'moderate' via the default.
    filterToolCalls: z
      .enum(["aggressive", "moderate", "off"])
      .default("moderate"),
    // After each daemon pass, check up to checkTranscriptsPerRun notes against
    // their transcripts (`vir audit --transcript`), oldest first: the agent
    // prunes transcripts (Claude Code: ~30 days), so a note left unchecked
    // can never be checked. Off by default: one paid call per note, priced
    // like a distill.
    // Optional, not defaulted: hand-built Config fixtures need not list them.
    // Absent = off / 20 (see audit/afterRun.ts).
    checkTranscripts: z.boolean().optional(),
    checkTranscriptsPerRun: z.number().int().positive().optional(),
    // Log every `vir query` / `vir_query` retrieval outcome to
    // ~/.vir/queries.jsonl (local-only, never transmitted). Default on:
    // the log is the baseline for ranking calibration, and usage that isn't
    // captured now can't be recovered later.
    logQueries: z.boolean().default(true),
    // Embedding backend override. ABSENT = auto-detect (Ollama if running,
    // else the on-demand local provider if installed, else none/TF-IDF).
    // `vir init` never asks — a new user has no basis to choose; detection +
    // the once-per-run offer handle it.
    embeddingProvider: z.enum(["ollama", "local", "none"]).optional(),
    // Max LLM calls one `vir connect` run may make (one per candidate rule).
    connectMaxCandidates: z.number().int().positive().default(10),
    // MMR diversity weight for `vir query` / `vir_query` retrieval. Applied in
    // the embedding path only (TF-IDF is too sparse to benefit). Default 0
    // since 0.29.0: on the 2026-10-16 retrieval eval, MMR at 0.3 lowered
    // nDCG@8 for both nomic (-0.089) and bge (-0.079), and under nomic it
    // rewarded off-topic outliers for being dissimilar.
    retrievalDiversity: z
      .number()
      .min(0)
      .max(1)
      .default(0)
      .describe(
        "MMR diversity parameter. 0.0 = pure relevance (default), 1.0 = pure diversity.",
      ),
    // Schema migrations applied (migrateConfigJson). Absent = before 0.29.0.
    configVersion: z.number().int().nonnegative().optional(),
    models: z
      .object({
        classify: z.string().default("claude-haiku-5-5"),
        // The "smart" model — used for decision-heavy / large sessions under
        // hybrid routing, and for every session when distillFast is unset.
        distill: z.string().default("claude-sonnet-5"),
        // The cheap model for routine sessions. Hybrid routing is OFF until
        // this is set, so existing installs keep using `distill` unchanged.
        distillFast: z.string().min(1).optional(),
        // Input-token ceiling above which a session is forced to `distill`.
        // Optional — selectDistillModel falls back to 100_000 when unset.
        distillThreshold: z.number().positive().optional(),
      })
      .default({
        classify: "claude-haiku-5-5",
        distill: "claude-sonnet-5",
      }),
    // Per-provider, per-model price overrides ($/1M tokens). Optional and
    // partial — set only the rates you want to override; anything unset falls
    // back to the built-in DEFAULT_PRICING. Kie users especially: vir's Kie
    // defaults are approximate, so override here if `vir cost` looks off.
    pricing: z
      .object({
        anthropic: z
          .record(
            z.string(),
            z.object({
              inputPer1M: z.number().nonnegative().optional(),
              outputPer1M: z.number().nonnegative().optional(),
            }),
          )
          .optional(),
        kie: z
          .record(
            z.string(),
            z.object({
              inputPer1M: z.number().nonnegative().optional(),
              outputPer1M: z.number().nonnegative().optional(),
            }),
          )
          .optional(),
      })
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.claudeProjectsDir && !val.codexSessionsDir) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["claudeProjectsDir"],
        message:
          "configure at least one session source (claudeProjectsDir or codexSessionsDir)",
      });
    }
    if (val.provider === "anthropic" && !val.anthropicApiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["anthropicApiKey"],
        message: "anthropicApiKey is required when provider is 'anthropic'",
      });
    }
    if (val.provider === "kie" && !val.kieApiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kieApiKey"],
        message: "kieApiKey is required when provider is 'kie'",
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export const VIR_DIR = join(homedir(), ".vir");
export const CONFIG_PATH = join(VIR_DIR, "config.json");
export const STATE_PATH = join(VIR_DIR, "vir.db");
// One-shot migration: older builds used `state.db`. If only the old file
// exists, rename it on startup so the docs match reality. Never overwrites
// an existing `vir.db`.
export const LEGACY_STATE_PATH = join(VIR_DIR, "state.db");
export const DAEMON_LOG_PATH = join(VIR_DIR, "daemon.log");

// THE redaction helper for secret config values (API keys, tokens). Every
// place that renders a secret to a terminal, log, or error message must route
// through this — never slice keys ad hoc at the call site. First 8 + last 5
// for long secrets ("sk-ant-a…5rgAA": enough to recognize which key, useless
// to reconstruct); anything shorter is fully masked because first8+last5
// would leak most of it.
export function maskSecret(secret: string): string {
  if (secret.length === 0) return "";
  if (secret.length < 20) return "•".repeat(secret.length);
  return `${secret.slice(0, 8)}…${secret.slice(-5)}`;
}

export function expandHome(p: string): string {
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p === "~") return homedir();
  return p;
}

export function ensureVirDir(): void {
  if (!existsSync(VIR_DIR)) mkdirSync(VIR_DIR, { recursive: true });
  // The dir holds config.json with API keys — keep it owner-only.
  try {
    chmodSync(VIR_DIR, 0o700);
  } catch {
    // best-effort (e.g. exotic filesystems); never block on a chmod
  }
}

export function configExists(): boolean {
  return existsSync(CONFIG_PATH);
}

// Bumped when a stored value must change meaning on upgrade. saveConfig
// persists every defaulted field, so a changed default alone never reaches an
// existing install: the old default is already written into its config.json.
export const CONFIG_VERSION = 1;

// Pure: brings a decoded config.json up to CONFIG_VERSION. Each step runs once;
// the stamped version keeps a value the user sets afterwards from being
// migrated again.
export function migrateConfigJson(raw: Record<string, unknown>): {
  json: Record<string, unknown>;
  changed: boolean;
} {
  const from = typeof raw["configVersion"] === "number" ? raw["configVersion"] : 0;
  if (from >= CONFIG_VERSION) return { json: raw, changed: false };
  const json: Record<string, unknown> = { ...raw };
  // v1 (0.29.0): 0.3 was the persisted MMR default, not a choice. A user who
  // picked exactly 0.3 is reset once; the changelog says so.
  if (from < 1 && json["retrievalDiversity"] === 0.3) json["retrievalDiversity"] = 0;
  json["configVersion"] = CONFIG_VERSION;
  return { json, changed: true };
}

// Owner read/write only, from the first byte. Writing in place would create the
// file with the default umask (often 0644) and leave an existing file's wider
// mode in place until a chmod. A 0600 temp file renamed over it is never
// readable by anyone else.
export function writePrivateFile(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function writeConfigFile(json: unknown): void {
  // Holds the API keys.
  writePrivateFile(CONFIG_PATH, JSON.stringify(json, null, 2));
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(
      `Config not found at ${CONFIG_PATH}. Run \`vir init\` first.`,
    );
  }
  // Migrate pre-0.3.5 installs whose config.json is group/world-readable —
  // it holds API keys, so tighten to 0600 silently. Best-effort.
  try {
    if (statSync(CONFIG_PATH).mode & 0o077) chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // ignore — a failed chmod must never block loading config
  }
  const decoded = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
  const { json, changed } = migrateConfigJson(decoded);
  if (changed) {
    try {
      // The user's own file shape, plus the migration — no defaults filled in.
      writeConfigFile(json);
    } catch {
      // A read-only config still loads migrated; the migration reruns next load.
    }
  }
  const parsed = ConfigSchema.parse(json);
  return {
    ...parsed,
    vaultPath: expandHome(parsed.vaultPath),
    ...(parsed.claudeProjectsDir
      ? { claudeProjectsDir: expandHome(parsed.claudeProjectsDir) }
      : {}),
    ...(parsed.codexSessionsDir
      ? { codexSessionsDir: expandHome(parsed.codexSessionsDir) }
      : {}),
    ...(parsed.articlesDir
      ? { articlesDir: expandHome(parsed.articlesDir) }
      : {}),
    ...(parsed.pdfsDir ? { pdfsDir: expandHome(parsed.pdfsDir) } : {}),
  };
}

export function saveConfig(cfg: Config): void {
  ensureVirDir();
  if (!existsSync(dirname(CONFIG_PATH))) {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  }
  // A config written by this build is current by definition.
  writeConfigFile({ ...cfg, configVersion: CONFIG_VERSION });
}
