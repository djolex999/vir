import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema, STATE_PATH } from "../config.js";
import type { ProjectGroup } from "../pipeline/projects.js";
import { buildProjectsReport, gatherProjectsReport, type SessionMetaRow } from "./projects.js";

const groups: ProjectGroup[] = [
  {
    name: "vir",
    sessions: [
      { path: "/t/vir/a.jsonl", hash: "h1", size: 100 },
      { path: "/t/vir/b.jsonl", hash: "h2", size: 200 },
      { path: "/t/vir/c.jsonl", hash: "h3", size: 300 },
    ],
    totalBytes: 600,
  },
  {
    name: "scratch",
    sessions: [
      { path: "/t/scratch/d.jsonl", hash: "h4", size: 400 },
      { path: "/t/scratch/e.jsonl", hash: "h5", size: 500 },
    ],
    totalBytes: 900,
  },
  {
    name: "mystery",
    sessions: [{ path: "/t/mystery/f.jsonl", hash: "h6", size: 700 }],
    totalBytes: 700,
  },
];

const meta: SessionMetaRow[] = [
  // vir: one distilled, one heuristic-skip, one unseen (include → just new)
  { path: "/t/vir/a.jsonl", hash: "h1", skipped: 0, skipReason: null, hasContent: 1 },
  { path: "/t/vir/b.jsonl", hash: "h2", skipped: 1, skipReason: null, hasContent: 0 },
  // scratch: one recorded excluded, one unseen (exclude → counts excluded)
  { path: "/t/scratch/d.jsonl", hash: "h4", skipped: 1, skipReason: "project-excluded", hasContent: 0 },
  // mystery: one recorded pending
  { path: "/t/mystery/f.jsonl", hash: "h6", skipped: 1, skipReason: "project-pending", hasContent: 0 },
];

const decisions = { vir: "include", scratch: "exclude" } as const;
const estCost = (size: number): number => size / 100;

describe("buildProjectsReport", () => {
  const rows = buildProjectsReport(groups, meta, decisions, estCost);
  const byName = new Map(rows.map((r) => [r.name, r]));

  it("reports one row per project seen", () => {
    expect(rows).toHaveLength(3);
  });

  it("labels decisions three-state, undecided visible", () => {
    expect(byName.get("vir")?.decision).toBe("include");
    expect(byName.get("scratch")?.decision).toBe("exclude");
    expect(byName.get("mystery")?.decision).toBe("undecided");
  });

  it("counts distilled from DB content rows", () => {
    expect(byName.get("vir")?.distilled).toBe(1);
  });

  it("counts recorded and unseen sessions of an excluded project as excluded", () => {
    expect(byName.get("scratch")?.excluded).toBe(2);
    expect(byName.get("scratch")?.pending).toBe(0);
  });

  it("counts recorded-pending and unseen sessions of an undecided project as pending, with est cost", () => {
    const mystery = byName.get("mystery");
    expect(mystery?.pending).toBe(1);
    expect(mystery?.estPendingCost).toBeCloseTo(7);
  });

  it("an unseen session in an included project is neither pending nor excluded", () => {
    const vir = byName.get("vir");
    expect(vir?.pending).toBe(0);
    expect(vir?.excluded).toBe(0);
    expect(vir?.sessions).toBe(3);
  });

  it("attaches nested transcript counts separately, defaulting to zero", () => {
    const withNested = buildProjectsReport(
      groups,
      meta,
      decisions,
      estCost,
      new Map([["vir", { workflow: 44, sidechain: 2 }]]),
    );
    const vir = withNested.find((r) => r.name === "vir");
    const scratch = withNested.find((r) => r.name === "scratch");
    expect(vir?.workflowSessions).toBe(44);
    expect(vir?.sidechainSessions).toBe(2);
    // nested transcripts never inflate the decidable session count
    expect(vir?.sessions).toBe(3);
    expect(scratch?.workflowSessions).toBe(0);
    expect(scratch?.sidechainSessions).toBe(0);
  });
});

describe("buildProjectsReport — agent annotation separate from workflow/sidechain", () => {
  it("carries agent counts through the nested map", () => {
    const rows = buildProjectsReport(
      groups,
      meta,
      decisions,
      estCost,
      new Map([["vir", { workflow: 1, sidechain: 2, agent: 22 }]]),
    );
    const vir = rows.find((r) => r.name === "vir");
    expect(vir?.agentSessions).toBe(22);
    expect(vir?.workflowSessions).toBe(1);
    expect(vir?.sessions).toBe(3);
    expect(rows.find((r) => r.name === "scratch")?.agentSessions).toBe(0);
  });
});

describe("buildProjectsReport — sources per project", () => {
  it("lists every agent behind a project, merged by name", () => {
    const g = [{ name: "growthq", totalBytes: 2, sessions: [
      { path: "/claude/-x-growthq/a.jsonl", hash: "a", size: 1 },
      { path: "/codex/2026/rollout-b.jsonl", hash: "b", size: 1 },
    ] }];
    const sourceOf = (p: string) => (p.startsWith("/codex/") ? ("codex" as const) : ("claude-code" as const));
    const [row] = buildProjectsReport(g, [], {}, estCost, undefined, sourceOf);
    expect(row?.sources).toEqual(["claude-code", "codex"]);
  });

  it("defaults to claude-code when no resolver is given", () => {
    expect(rows0()[0]?.sources).toEqual(["claude-code"]);
  });
});

function rows0() {
  return buildProjectsReport([{ name: "vir", totalBytes: 1, sessions: [{ path: "/t/vir/a.jsonl", hash: "a", size: 1 }] }], [], {}, estCost);
}

describe("buildProjectsReport: temp-folders", () => {
  it("shows as excluded with nothing pending, rows recorded before the upgrade included", () => {
    const [row] = buildProjectsReport(
      [{ name: "temp-folders", sessions: [
        { path: "/t/x/old.jsonl", hash: "a", size: 100 },
        { path: "/t/x/new.jsonl", hash: "b", size: 100 },
      ], totalBytes: 200 }],
      [{ path: "/t/x/old.jsonl", hash: "a", skipped: 1, skipReason: "project-pending", hasContent: 0 }],
      {},
      estCost,
    );
    expect(row).toMatchObject({ decision: "exclude", pending: 0, excluded: 2, estPendingCost: 0, pendingPaths: [] });
  });
});

describe("gatherProjectsReport with session rows passed in", () => {
  it("uses them and never opens (or creates) the database", () => {
    const root = mkdtempSync(join(tmpdir(), "vir-projects-report-"));
    try {
      mkdirSync(join(root, "-code-alpha"));
      const done = join(root, "-code-alpha", "done.jsonl");
      const waiting = join(root, "-code-alpha", "waiting.jsonl");
      writeFileSync(done, "{}");
      writeFileSync(waiting, "{}");
      const cfg = ConfigSchema.parse({
        vaultPath: root,
        claudeProjectsDir: root,
        provider: "claude-cli",
      });
      const rows = gatherProjectsReport(cfg, [
        { path: done, hash: "h", skipped: 0, skipReason: null, hasContent: 1 },
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sessions: 2, distilled: 1, pending: 1, pendingPaths: [waiting] });
      expect(existsSync(STATE_PATH)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
