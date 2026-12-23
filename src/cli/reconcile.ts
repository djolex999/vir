import chalk from "chalk";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { Config } from "../config.js";
import { readCostLog } from "../cost/log.js";
import { computeCost } from "../cost/pricing.js";
import { Distiller, normalizeModelName, resolveModelShorthand } from "../pipeline/distiller.js";
import { SubscriptionLimitError } from "../pipeline/subscription.js";
import { acquireLock, LockHeldError, releaseLock } from "../pipeline/lock.js";
import { decideProject } from "../pipeline/projects.js";
import { buildSources, resolveSource } from "../sources/registry.js";
import type { SessionSource } from "../sources/types.js";
import { scrub } from "../pipeline/scrubber.js";
import { filterToolCalls } from "../pipeline/toolCallFilter.js";
import { transcriptReadable } from "../pipeline/transcriptFile.js";
import { VaultWriter } from "../pipeline/writer.js";
import { distillOneSession } from "../pipeline/distillSession.js";
import { CLAUDE_CLI_SESSION_CAP } from "../pipeline/run.js";
import { findDroppedSessions } from "./reconcileDropped.js";
import {
  deriveSessionId,
  MAX_DISTILL_ATTEMPTS,
  StateDb,
  type SessionRow,
  type SkipReason,
} from "../state/db.js";
import * as ui from "../ui/display.js";
import { isSubscriptionProvider } from "../pipeline/subscription.js";
import { sessionSuffix } from "../pipeline/slug.js";

export interface ReconcileOptions {
  dryRun?: boolean;
  yes?: boolean;
  // Include retry-exhausted sessions (attempts >= MAX_DISTILL_ATTEMPTS).
  force?: boolean;
  // Instead of failed sessions, retry the ones the classifier dropped before
  // 0.44.2 without recording why.
  notKept?: boolean;
  // Most sessions to retry in one go (notKept only).
  limit?: number;
}

// Same batch size as one vir run on a subscription provider.
export const DEFAULT_NOT_KEPT_LIMIT = CLAUDE_CLI_SESSION_CAP;

// Cost-estimate constants must stay in sync with run.ts's dry-run estimator —
// transcripts tokenize denser than the chars/4 house heuristic, ~chars/3, and
// classify/distill output medians come from real cost.log calibration.
const CHARS_PER_TOKEN = 3;
const CLASSIFY_OUTPUT_TOKENS = 350;
const DISTILL_OUTPUT_TOKENS = 4500;

// Pure selector for unit tests. Mirrors the SQL filter in
// db.listReconcileTargets exactly: skipped=0 (we tried to distill) AND
// content is null-or-empty (no usable output landed).
//
// Both shapes share one cause — pre-0.7.2 the Kie-200-with-body-error path
// silently produced an empty distill string; errored runs landed as null.
// Reconcile retries either.
// Mirror of StateDb.listReconcileTargets — keep the two predicates identical.
// Retry-exhausted rows (attempts >= MAX_DISTILL_ATTEMPTS) are excluded unless
// force: `vir reconcile --force` is the ONLY path that retries them.
export function selectReconcileTargets(
  rows: SessionRow[],
  force = false,
): SessionRow[] {
  return rows.filter(
    (r) =>
      r.skipped === 0 &&
      (r.content === null ||
        r.content === "" ||
        (r.error !== null && r.error !== "")) &&
      (force || (r.attempts ?? 0) < MAX_DISTILL_ATTEMPTS),
  );
}

// The filters `vir run` applies before any paid call, in the same order:
// transcript category, SDK-agent entrypoint, project decision. A row that
// errored before these existed (or before a project was excluded) must not be
// retried past them. Returns the skip reason, or null when the row may retry.
export function reconcileGate(
  t: Pick<SessionRow, "path">,
  cfg: Pick<
    Config,
    | "claudeProjectsDir"
    | "codexSessionsDir"
    | "workflowTranscripts"
    | "agentTranscripts"
    | "projects"
  >,
  sources: SessionSource[] = buildSources(cfg),
): { reason: SkipReason; entrypoint?: string } | null {
  const source = resolveSource(sources, t.path);
  if (cfg.workflowTranscripts !== "include") {
    const cat = source.category(t.path);
    if (cat !== "session") {
      return {
        reason: cat === "workflow" ? "workflow-transcript" : "sidechain-transcript",
      };
    }
  }
  if (cfg.agentTranscripts !== "include") {
    const entrypoint = source.agentEntrypoint(t.path);
    if (entrypoint !== null) return { reason: "agent-transcript", entrypoint };
  }
  const decision = decideProject(
    source.projectName(t.path),
    cfg.projects ?? {},
  );
  if (decision === "exclude") return { reason: "project-excluded" };
  if (decision === "pending") return { reason: "project-pending" };
  return null;
}

// A target whose transcript is gone can't be retried. If an earlier good
// distill survives (the orphan shape: error set, content kept), the stale
// error is the only thing hiding that note from listDistilled — clear it.
// Must run BEFORE any missing-file skip, or the orphan is stranded forever.
export function handleMissingSource(
  t: Pick<SessionRow, "path" | "content">,
  clearError: (path: string) => void,
): "restored" | "missing" {
  if (t.content === null || t.content === "") return "missing";
  clearError(t.path);
  return "restored";
}

export interface ReconcileTargetSummary {
  path: string;
  sessionId: string;
  hadCostRecord: boolean;
  estimatedCost: number;
  // The transcript is gone (Claude Code deletes old ones; a Codex thread may
  // have been archived or deleted): it cannot be
  // retried, only an earlier note restored, so it costs nothing.
  missing: boolean;
}

// Retry cost for display: the subscription path spends quota, not dollars,
// so it never shows a misleading $0.
export function reconcileCostLabel(
  provider: Config["provider"],
  usd: number,
): string {
  return isSubscriptionProvider(provider) ? "quota" : ui.formatUsd(usd);
}

// Build the per-target summary (cost estimate + collateral flag) without doing
// any network work. Used by both the dry-run report and the live confirmation.
export function summarizeReconcileTargets(
  cfg: Config,
  targets: SessionRow[],
  costSessionIds: Set<string>,
  forceDistillModel?: string,
): {
  rows: ReconcileTargetSummary[];
  totalCost: number;
  collateralCount: number;
} {
  const classifyModel = normalizeModelName(cfg.models.classify, cfg.provider);
  const distillModel = normalizeModelName(
    resolveModelShorthand(forceDistillModel ?? cfg.models.distill),
    cfg.provider,
  );
  let totalCost = 0;
  let collateralCount = 0;
  const rows: ReconcileTargetSummary[] = [];
  const sources = buildSources(cfg);

  for (const t of targets) {
    const sessionId = deriveSessionId(t.path);
    const hadCostRecord = costSessionIds.has(sessionId);
    if (hadCostRecord) collateralCount += 1;

    let estimatedCost = 0;
    const missing = !transcriptReadable(t.path);
    // Subscription path: retries cost quota, not dollars — estimate stays 0.
    if (!isSubscriptionProvider(cfg.provider) && !missing) {
      try {
        const parsed = resolveSource(sources, t.path).parse(t.path, t.hash);
        const classifyIn = Math.ceil(
          scrub(parsed.rawSummary).length / CHARS_PER_TOKEN,
        );
        const distillIn = Math.ceil(
          scrub(
            filterToolCalls(parsed.transcriptText, cfg.filterToolCalls).filtered,
          ).length / CHARS_PER_TOKEN,
        );
        estimatedCost =
          computeCost(
            cfg.provider,
            classifyModel,
            classifyIn,
            CLASSIFY_OUTPUT_TOKENS,
            cfg.pricing,
            cfg.kieTopUpTier,
          ) +
          computeCost(
            cfg.provider,
            distillModel,
            distillIn,
            DISTILL_OUTPUT_TOKENS,
            cfg.pricing,
            cfg.kieTopUpTier,
          );
      } catch {
        // Bad jsonl now — we'll still attempt retry, but skip the estimate.
      }
    }
    totalCost += estimatedCost;
    rows.push({
      path: t.path,
      sessionId,
      hadCostRecord,
      estimatedCost,
      missing,
    });
  }
  return { rows, totalCost, collateralCount };
}

async function confirmReconcile(targetCount: number, cost: string): Promise<boolean> {
  ui.box(
    [
      `${ui.text(String(targetCount))} ${ui.dim("sessions to retry")}`,
      `${ui.dim("estimated:")} ${ui.warn(cost)}`,
    ],
    { title: "reconcile cost estimate" },
  );
  const rl = createInterface({ input: stdin, output: stdout });
  const ans = (await rl.question(ui.muted("continue? (y/n) ")))
    .trim()
    .toLowerCase();
  rl.close();
  return ans === "y" || ans === "yes";
}

export async function runReconcile(
  cfg: Config,
  opts: ReconcileOptions = {},
): Promise<void> {
  // Reconcile calls the distiller — same lock as vir run, except dry-run
  // (read-only). Second acquirer exits with the holder's PID, no wait.
  const needsLock = opts.dryRun !== true;
  if (needsLock) {
    try {
      acquireLock();
    } catch (err) {
      if (err instanceof LockHeldError) {
        ui.row(ui.warn(ui.WARN_GLYPH), ui.text(err.message));
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  }
  const db = new StateDb();
  try {
    ui.header(opts.dryRun ? "reconcile  --dry-run" : "reconcile");
    ui.blank();

    const candidates = opts.notKept
      ? db.listSkippedWithoutReason()
      : selectReconcileTargets(db.listReconcileTargets(), opts.force === true);
    // Same filters as `vir run`. A gated row leaves the retry list with its
    // skip reason (it re-enters if the config changes); one that still holds
    // an earlier good note keeps it, since excluding never touches notes.
    const sources = buildSources(cfg);
    let targets: SessionRow[] = [];
    const gatedBy = new Map<SkipReason, number>();
    for (const t of candidates) {
      const gate = transcriptReadable(t.path) ? reconcileGate(t, cfg, sources) : null;
      if (gate === null) {
        targets.push(t);
        continue;
      }
      gatedBy.set(gate.reason, (gatedBy.get(gate.reason) ?? 0) + 1);
      if (opts.dryRun) continue;
      if (t.content !== null && t.content !== "") {
        db.keepNote(t.path, t.hash);
      } else {
        db.record({
          path: t.path,
          hash: t.hash,
          skipped: true,
          notePaths: [],
          skipReason: gate.reason,
          ...(gate.entrypoint ? { entrypoint: gate.entrypoint } : {}),
        });
      }
    }
    if (gatedBy.size > 0) {
      const total = [...gatedBy.values()].reduce((a, b) => a + b, 0);
      const parts = [...gatedBy.entries()].map(([r, n]) => `${n} ${r}`).join(", ");
      ui.row(
        ui.warn(ui.WARN_GLYPH),
        ui.text(
          `${total} excluded by the same filters as vir run (${parts})${opts.dryRun ? "" : " — recorded, not retried"}`,
        ),
      );
    }
    let laterCount = 0;
    if (opts.notKept) {
      const dropped = findDroppedSessions(targets, cfg, db, sources);
      targets = dropped.sessions.slice(0, opts.limit ?? DEFAULT_NOT_KEPT_LIMIT);
      laterCount = dropped.sessions.length - targets.length;
      if (dropped.gone > 0) {
        ui.line(ui.dim(`  ${dropped.gone} skipped session(s) can't be checked — transcript gone`));
      }
    }
    if (targets.length === 0) {
      ui.row(
        ui.success(ui.CHECK),
        ui.text(
          opts.notKept
            ? "nothing to retry — no session was dropped without a reason"
            : "nothing to reconcile — every session has content",
        ),
      );
      return;
    }

    // Build the set of session IDs that already have any distill cost record,
    // so we can report "false-cost collateral" — sessions we paid for but got
    // no content from.
    const costSessionIds = new Set<string>();
    for (const r of readCostLog()) {
      if (
        r.stage === "distill" &&
        r.session &&
        r.estimated_cost_usd !== null &&
        r.estimated_cost_usd > 0
      ) {
        costSessionIds.add(r.session);
      }
    }

    const { rows, totalCost, collateralCount } = summarizeReconcileTargets(
      cfg,
      targets,
      costSessionIds,
    );

    for (const r of rows) {
      const id = sessionSuffix(r.sessionId);
      const marker = r.hadCostRecord ? ui.warn("$") : ui.dim(" ");
      const est = r.missing
        ? "transcript gone"
        : `est ${reconcileCostLabel(cfg.provider, r.estimatedCost)}`;
      const project = opts.notKept
        ? `  ${ui.dim(resolveSource(sources, r.path).projectName(r.path))}`
        : "";
      ui.line(
        `  ${ui.dim(ui.BULLET)} ${marker} ${ui.text(id.padEnd(10))}  ${ui.dim(est)}${project}`,
      );
    }
    const missingCount = rows.filter((r) => r.missing).length;
    ui.blank();
    ui.divider();
    ui.summary({
      recoverable: { value: rows.length - missingCount, color: ui.info },
      "transcript gone": {
        value: missingCount,
        color: missingCount > 0 ? ui.warn : ui.dim,
      },
      "est. retry cost": {
        value: reconcileCostLabel(cfg.provider, totalCost),
        color: ui.warn,
      },
      ...(opts.notKept
        ? { "left for next time": { value: laterCount, color: ui.dim } }
        : {
            "false-cost collateral": {
              value: collateralCount,
              color: collateralCount > 0 ? ui.warn : ui.dim,
            },
          }),
    });
    ui.divider();

    if (opts.dryRun) {
      ui.line(
        ui.dim(
          opts.notKept
            ? "  dry run — nothing retried."
            : "  dry run — nothing retried. Collateral count = sessions we paid for but got no content from.",
        ),
      );
      return;
    }

    if (opts.yes !== true) {
      const proceed = await confirmReconcile(rows.length, reconcileCostLabel(cfg.provider, totalCost));
      if (!proceed) {
        ui.line(ui.dim("aborted"));
        return;
      }
    }

    const writer = new VaultWriter(cfg, db);
    const distiller = new Distiller(cfg);
    let recovered = 0;
    let stillFailed = 0;
    let missingFile = 0;
    let notKept = 0;

    for (const t of targets) {
      if (!transcriptReadable(t.path)) {
        if (handleMissingSource(t, (p) => db.clearError(p)) === "restored") {
          recovered += 1;
          ui.row(
            ui.success(ui.CHECK),
            ui.text("source gone — restored last good note"),
          );
        } else {
          missingFile += 1;
          ui.row(
            ui.warn(ui.WARN_GLYPH),
            ui.text(`missing on disk — skipped: ${t.path.slice(-60)}`),
          );
        }
        continue;
      }
      // Bypass the SHA-256 processed-cache check intentionally — these rows
      // are cached but we know their stored content is empty, so we want a
      // forced retry. Parse, score, distill, then update the row in place.
      try {
        const source = resolveSource(sources, t.path);
        const parsed = source.parse(t.path, t.hash, source.projectName(t.path));
        const outcome = await distillOneSession(parsed, t, {
          cfg,
          db,
          distiller,
          writer,
        });
        if (outcome.kind !== "distilled") {
          // Filtered or not worth a note. A row with a last good note keeps it
          // (served again); one without is recorded skipped so a future pass
          // doesn't keep retrying it.
          if (outcome.kind === "not-kept" && !outcome.keptNote) {
            notKept += 1;
            ui.line(ui.dim(`  ${ui.BULLET} not worth a note: ${outcome.reason}`));
          }
          if (outcome.kind !== "deferred" && outcome.keptNote) {
            recovered += 1;
            ui.row(
              ui.success(ui.CHECK),
              ui.text("skipped retry — kept last good note"),
            );
          }
          continue;
        }
        recovered += 1;
        ui.categoryRow(
          outcome.note.classification.category,
          outcome.note.classification.topic,
        );
        // Same pacing as run.ts — let the provider breathe between calls.
        await new Promise((r) => setTimeout(r, 2000));
      } catch (err) {
        // A subscription limit halts reconcile exactly like the run loop:
        // one wall, not N failures — and force-retries against it would burn
        // quota for nothing. Remaining targets stay eligible for the next pass.
        if (err instanceof SubscriptionLimitError) {
          ui.row(ui.errorColor(ui.CROSS), ui.text(err.message));
          process.exitCode = 1;
          break;
        }
        // A retry that fails again stays a reconcile target (content still
        // null/empty, never marked processed-with-empty).
        stillFailed += 1;
        const msg = (err as Error).message ?? String(err);
        // Count the failure like vir run does: recordError keeps the row's
        // hash and content and bumps attempts, so a target that keeps failing
        // is parked after MAX_DISTILL_ATTEMPTS instead of retried (and paid
        // for) on every pass. --force still retries parked rows.
        try {
          db.recordError(t.path, t.hash, msg);
        } catch {
          // a bookkeeping failure must not hide the retry result
        }
        ui.row(
          ui.errorColor(ui.CROSS),
          ui.text(`retry failed: ${sessionSuffix(deriveSessionId(t.path))} — ${msg}`),
        );
      }
    }

    ui.blank();
    ui.divider();
    ui.summary({
      recovered: { value: recovered, color: ui.success },
      ...(notKept > 0 ? { "not worth a note": { value: notKept, color: ui.dim } } : {}),
      "still failed": {
        value: stillFailed,
        color: stillFailed > 0 ? ui.errorColor : ui.dim,
      },
      "missing file": {
        value: missingFile,
        color: missingFile > 0 ? ui.warn : ui.dim,
      },
    });
    ui.divider();

    // Surface "still failed" via a non-zero exit so the caller (or a CI
    // harness running reconcile periodically) knows recovery is incomplete.
    // The wrapper in cli.ts treats `process.exitCode = 1` as the failure
    // signal; we DON'T throw because the partial recovery is real progress.
    if (stillFailed > 0) {
      process.exitCode = 1;
      ui.line(
        chalk.dim(
          `  ${stillFailed} session(s) still failed — re-run \`vir reconcile\` after the underlying cause is fixed`,
        ),
      );
    }
  } finally {
    db.close();
    if (needsLock) releaseLock();
  }
}
