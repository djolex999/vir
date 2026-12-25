import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeCodeSource } from "./claudeCode.js";

let root: string;

function writeJsonl(path: string, lines: object[]): void {
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vir-src-claude-"));
  const proj = join(root, "-tmp-proj");
  mkdirSync(join(proj, "s1", "subagents"), { recursive: true });
  writeJsonl(join(proj, "s1.jsonl"), [
    { type: "user", entrypoint: "cli", message: { role: "user", content: "hi" } },
  ]);
  writeJsonl(join(proj, "s1", "subagents", "agent-a.jsonl"), [
    { type: "user", isSidechain: true, message: { role: "user", content: "x" } },
  ]);
  writeJsonl(join(proj, "s2.jsonl"), [
    { type: "user", entrypoint: "sdk-py", message: { role: "user", content: "review" } },
  ]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createClaudeCodeSource", () => {
  it("delegates to the existing Claude Code functions", () => {
    const src = createClaudeCodeSource(root);
    const found = src.scan();
    expect(found).toHaveLength(3);
    expect(new Set(found.map((s) => s.source))).toEqual(new Set(["claude-code"]));
    const sub = found.find((s) => s.path.includes("subagents"));
    expect(sub && src.category(sub.path)).toBe("sidechain");
    expect(src.agentEntrypoint(join(root, "-tmp-proj", "s2.jsonl"))).toBe("sdk-py");
    expect(src.agentEntrypoint(join(root, "-tmp-proj", "s1.jsonl"))).toBeNull();
    expect(src.owns(join(root, "-tmp-proj", "s1.jsonl"))).toBe(true);
    expect(src.owns("/elsewhere/x.jsonl")).toBe(false);
    expect(src.owns(root)).toBe(false);
    expect(src.retentionDays).toBe(30);
  });

  it("decodes each project dir once, not once per session", () => {
    const readDir = vi.fn((_path: string): string[] => []);
    const src = createClaudeCodeSource(root, { readDir });
    src.projectName(join(root, "-tmp-proj", "s1.jsonl"));
    src.projectName(join(root, "-tmp-proj", "s2.jsonl"));
    const calls = readDir.mock.calls.length;
    src.projectName(join(root, "-tmp-proj", "s1", "subagents", "agent-a.jsonl"));
    expect(readDir.mock.calls.length).toBe(calls);
  });
});

describe("claude source: temp folders", () => {
  const temp = (r: string): string => join(r, "-private-tmp-demo", "s.jsonl");
  const readDir = (p: string): string[] =>
    ({ "/": ["private"], "/private": ["tmp"], "/private/tmp": ["demo"] })[p] ?? [];

  it("share one project instead of one each", () => {
    const src = createClaudeCodeSource(root, { readDir });
    expect(src.projectName(temp(root))).toBe("temp-folders");
    expect(src.projectName(join(root, "-private-var-folders-a-T-tmp-x", "s.jsonl"))).toBe("temp-folders");
  });

  it("keep their own name when the user already decided on it", () => {
    expect(createClaudeCodeSource(root, { readDir }, { demo: "include" }).projectName(temp(root))).toBe("demo");
    expect(createClaudeCodeSource(root, { readDir }, { demo: "exclude" }).projectName(temp(root))).toBe("demo");
  });

  it("including temp-folders never pulls in a deleted folder that may be an excluded one", () => {
    const name = (dir: string, projects: Record<string, "include" | "exclude">): string =>
      createClaudeCodeSource(root, { readDir }, projects).projectName(join(root, dir, "s.jsonl"));
    const gone = "-private-tmp-old-secret";
    expect(name(gone, { "temp-folders": "include", secret: "exclude" })).toBe(gone);
    expect(name(gone, { "temp-folders": "include" })).toBe("temp-folders");
    expect(name(gone, { secret: "exclude" })).toBe("temp-folders"); // excluded either way
  });
});

describe("claude source: .worktrees folders", () => {
  const TREE: Record<string, string[]> = {
    "/": ["code"],
    "/code": [".worktrees", "app"],
    "/code/.worktrees": ["live-task"],
    "/code/app": [".worktrees", ".claude"],
    "/code/app/.worktrees": ["feature-a"],
  };
  const deps = { readDir: (p: string) => TREE[p] ?? [], isRepo: (p: string) => p === "/code/app" };
  const name = (dir: string, projects: Record<string, "include" | "exclude"> = {}): string =>
    createClaudeCodeSource(root, deps, projects).projectName(join(root, dir, "s.jsonl"));

  it.each([
    ["still on disk", "-code--worktrees-live-task"],
    ["deleted", "-code--worktrees-gone-task"],
    ["nested", "-code--worktrees--worktrees-gone-fix"],
  ])("beside the repos (%s): one shared project", (_label, dir) => {
    expect(name(dir)).toBe("worktree-folders");
  });

  it.each([
    ["still on disk", "-code-app--worktrees-feature-a"],
    ["deleted", "-code-app--worktrees-gone"],
  ])("inside a repo (%s): the repo's project, never the excluded one", (_label, dir) => {
    expect(name(dir)).toBe("app");
  });

  it("Claude Code's own worktrees still belong to their repo", () => {
    expect(name("-code-app--claude-worktrees--worktrees-ds-task")).toBe("app");
  });

  it("does not guess when the parent folder is gone", () => {
    expect(name("-gone--worktrees-task")).toBe("-gone--worktrees-task");
  });

  it("keeps a name the user included, and folds in one they excluded", () => {
    expect(name("-code--worktrees-live-task", { "live-task": "include" })).toBe("live-task");
    expect(name("-code--worktrees-live-task", { "live-task": "exclude" })).toBe("worktree-folders");
  });

  it("including the shared project never pulls in one the user excluded", () => {
    const projects = { "worktree-folders": "include", "live-task": "exclude" } as const;
    expect(name("-code--worktrees-live-task", projects)).toBe("live-task");
  });

  // Once a folder is deleted its name can't be read back from disk, only
  // matched against the saved ones.
  it("an excluded task stays excluded after its folder is deleted", () => {
    expect(name("-code-app--worktrees-old-task", { app: "include", "old.task": "exclude" })).toBe("old.task");
    const shared = { "worktree-folders": "include", "old-task": "exclude" } as const;
    expect(name("-code--worktrees-old-task", shared)).toBe("old-task");
    expect(name("-code--worktrees--worktrees-old-task", shared)).toBe("old-task");
  });

  it("a deleted folder that may be an excluded one goes back to undecided, not to the repo", () => {
    const dir = "-code-app--worktrees-fix-secret"; // fix/secret or fix-secret
    expect(name(dir, { app: "include", secret: "exclude" })).toBe(dir);
    expect(name("-code-app--worktrees-feature-a", { app: "include", a: "exclude" })).toBe("app"); // on disk: no doubt
  });
});
