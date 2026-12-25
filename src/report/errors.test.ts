import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSegment } from "../pipeline/projects.js";
import { errorLine, scanErrors } from "./errors.js";

describe("errorLine", () => {
  it.each([
    ["skips the exit code", "Exit code 1\nls: docs/x: No such file or directory", "ls: docs/x: No such file or directory"],
    ["takes the end of a traceback", 'Traceback (most recent call last):\n  File "a.py", line 1\nModuleNotFoundError: No module named \'yaml\'', "ModuleNotFoundError: No module named 'yaml'"],
    ["unwraps a tool error", "<tool_use_error>File does not exist.</tool_use_error>", "File does not exist."],
    ["keeps a missing module, which is a setup problem", "src/a.ts(3,1): error TS2307: Cannot find module '@x/y'", "src/a.ts(3,1): error TS2307: Cannot find module '@x/y'"],
    ["ignores colour codes", "\u001b[31mfatal: not a git repository\u001b[0m", "fatal: not a git repository"],
  ])("%s", (_name, text, line) => {
    expect(errorLine(text)).toBe(line);
  });

  it.each([
    ["plain output", "Exit code 1\n# HANDOFF.md\nState as of today"],
    ["a search hit that mentions an error", "Exit code 1\nsrc/a.ts:12: throw new Error('missing key')"],
    ["a failing test, which is normal work", "Exit code 1\nFAIL src/a.test.ts > adds\nAssertionError: expected 1 to be 2"],
    ["a type error, which is normal work", "Exit code 2\nsrc/a.ts(3,1): error TS2339: Property 'x' does not exist on type 'Y'"],
    ["a test summary, which is normal work", "Exit code 1\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯"],
    ["printed code", "Exit code 1\nconst err = new Error(message);\nif (missing) {"],
    ["a call the user refused", "The user doesn't want to proceed with this tool use. The tool use was rejected"],
  ])("returns null for %s", (_name, text) => {
    expect(errorLine(text)).toBeNull();
  });

  it("falls back to the first line for tools other than the shell", () => {
    expect(errorLine("This tab shows a local file", false)).toBe("This tab shows a local file");
    expect(errorLine("This tab shows a local file")).toBeNull();
  });
});

describe("scanErrors", () => {
  let dir: string;
  let root: string;
  let projects: string;
  let n: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vir-report-"));
    root = join(dir, "my-app");
    projects = join(dir, "projects");
    n = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  interface Opts {
    cwd?: string;
    id?: string;
    tool?: string;
    sidechain?: boolean;
    entrypoint?: string;
    tail?: string;
    at?: string;
  }
  // One session with one failed call per text.
  const session = (texts: string[], o: Opts = {}): void => {
    const cwd = o.cwd ?? root;
    const folder = join(projects, encodeSegment(cwd));
    mkdirSync(folder, { recursive: true });
    n += 1;
    const base = { cwd, isSidechain: o.sidechain ?? false, entrypoint: o.entrypoint ?? "cli", timestamp: o.at ?? "2026-12-01T10:00:00.000Z" };
    const lines: unknown[] = [{ ...base, type: "user", message: { role: "user", content: "hi" } }];
    texts.forEach((text, i) => {
      const id = o.id ?? `t${n}-${i}`;
      lines.push({ ...base, type: "assistant", message: { content: [{ type: "tool_use", id, name: o.tool ?? "Bash", input: {} }] } });
      lines.push({ ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: [{ type: "text", text }] }] } });
    });
    writeFileSync(join(folder, `s${n}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + (o.tail ?? "\n"));
  };
  const times = (k: number, text: string, o: Opts = {}): void => {
    for (let i = 0; i < k; i += 1) session([text], o);
  };

  it("reports an error from three sessions and not one from two", async () => {
    times(3, "pdftoppm is not installed");
    times(2, "jq: command not found");
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ sessions: 5, toolCalls: 5, errors: 5 });
    expect(r.recurring).toEqual([
      expect.objectContaining({ tool: "Bash", example: "pdftoppm is not installed", sessions: 3, times: 3, lastSeen: "2026-12-01T10:00:00.000Z" }),
    ]);
  });

  it("groups the same error across worktrees, numbers and ids", async () => {
    session([`ls: ${root}/dist/a.js: No such file or directory (try 1, 0a1b2c3d4e)`]);
    session([`ls: ${root}/.claude/worktrees/fix-x/dist/a.js: No such file or directory (try 22, 9f8e7d6c5b)`], { cwd: join(root, ".claude", "worktrees", "fix-x") });
    session([`ls: dist/a.js: No such file or directory (try 3, ffffffffff)`]);
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ sessions: 3 }]);
  });

  it("puts every kind of approval stop in one group", async () => {
    session(["This command requires approval"]);
    session(["Contains brace with quote character (expansion obfuscation)"]);
    session(["A variable in this command can't be checked before it runs"]);
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ key: "approval", sessions: 3, times: 3 }]);
  });

  it("keeps a deny rule apart from approvals: that block is on purpose", async () => {
    times(3, "ls from 'private.txt' was blocked by a deny rule.");
    times(3, "This command requires approval");
    expect((await scanErrors(root, projects)).recurring.map((e) => e.key).sort()).toEqual(["Bash: ls from 'private.txt' was blocked by a deny rule.", "approval"]);
  });

  it.each([
    ["shell separators of any length", ["(eval):1: === not found", "(eval):1: ===== not found", "(eval):2: == not found"]],
    ["unquoted globs for any file type", ["(eval):1: no matches found: --include=*.ts", "(eval):1: no matches found: --include=*.test.ts", "(eval):1: no matches found: --include=*.rs"]],
    ["missing dependencies at any path", ["ls: node_modules/.bin/tsc: No such file or directory", "ls: node_modules: No such file or directory", "ls: node_modules/.bin/vitest: No such file or directory"]],
  ])("groups %s", async (_name, texts) => {
    for (const t of texts) session([t]);
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ sessions: 3 }]);
  });

  it("leaves out the Claude app's own tools, but keeps its pull request tools", async () => {
    times(3, "Error: session not found", { tool: "mcp__ccd_session_mgmt__archive_session" });
    times(3, "Error: menu item not found", { tool: "mcp__computer-use__app_menu" });
    times(3, "Auto merge is not allowed for this repository", { tool: "mcp__ccd_pr__set_auto_merge" });
    const r = await scanErrors(root, projects);
    expect(r.errors).toBe(9);
    expect(r.recurring).toMatchObject([{ tool: "mcp__ccd_pr__set_auto_merge" }]);
  });

  it("counts a call once when a resumed session copied it", async () => {
    times(3, "jq: command not found", { id: "same" });
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ toolCalls: 1, errors: 1, recurring: [] });
  });

  it("leaves out a neighbour with the same prefix, subagents and headless runs", async () => {
    times(3, "jq: command not found", { cwd: `${root}-api` });
    times(3, "jq: command not found", { sidechain: true });
    times(3, "jq: command not found", { entrypoint: "sdk-cli" });
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ sessions: 0, toolCalls: 0, recurring: [] });
  });

  it("skips a broken line and keeps the rest", async () => {
    times(3, "jq: command not found", { tail: '\n{"type":"assist' });
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ sessions: 3 }]);
  });

  it("redacts a key before it can be shown", async () => {
    times(3, "Error: invalid key sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
    const [e] = (await scanErrors(root, projects)).recurring;
    expect(e?.example).toContain("[REDACTED_ANTHROPIC_KEY]");
    expect(JSON.stringify(e)).not.toContain("abcdefghijkl");
  });

  it("shows ten at most, most sessions first", async () => {
    const letters = "abcdefghijkl".split("");
    letters.forEach((l, i) => times(i === 11 ? 4 : 3, `${l}${l}tool: command not found`));
    const { recurring: r, recurringTotal } = await scanErrors(root, projects);
    expect(recurringTotal).toBe(12);
    expect(r).toHaveLength(10);
    expect(r[0]).toMatchObject({ sessions: 4, example: "lltool: command not found" });
  });

  it("cuts a long message between words", async () => {
    times(3, `Error: ${"word ".repeat(100)}`);
    expect((await scanErrors(root, projects)).recurring[0]?.example).toMatch(/word…$/);
  });

  it("returns an empty scan when there is no transcript folder", async () => {
    expect(await scanErrors(root, join(dir, "nope"))).toMatchObject({ sessions: 0, from: null, to: null, recurring: [] });
  });
});
