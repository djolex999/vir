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
    ["stops at the end of the traceback, not of the output", "Traceback (most recent call last):\n  File \"a.py\", line 1\nKeyError: 'x'\nJane Doe,1990-02-03", "KeyError: 'x'"],
    ["reads the last of two tracebacks", "Traceback (most recent call last):\n  File \"a.py\"\nKeyError: 'x'\n\nDuring handling of the above exception, another exception occurred:\n\nTraceback (most recent call last):\n  File \"b.py\"\nValueError: bad\nrow 1", "ValueError: bad"],
    ["knows zsh's missing command", "zsh:1: command not found: pdftoppm", "zsh:1: command not found: pdftoppm"],
    ["knows bash's missing command", "-bash: jq: command not found", "-bash: jq: command not found"],
    ["knows a missing Python module", "/usr/bin/python3: No module named pytest", "/usr/bin/python3: No module named pytest"],
    ["keeps an error that ends in JSON", 'Error: request failed {"code":"42P01"}', 'Error: request failed {"code":"42P01"}'],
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
    ["a Jest summary", "Tests:       1 failed, 5 passed, 6 total"],
    ["a pytest summary", "=== 1 failed, 4 passed in 0.12s ===\n1 failed, 4 passed in 0.12s\nFAILED tests/a.py::test_x - assert 1 == 2"],
    ["a cargo test summary", "test result: FAILED. 1 passed; 1 failed; 0 ignored"],
    ["a Rust compile error", "error[E0308]: mismatched types\nerror: could not compile `app` (lib) due to 1 previous error"],
    ["a mypy result", "app/a.py:3: error: Incompatible return value  [return-value]\nFound 1 error in 1 file (checked 4 source files)"],
    ["an ESLint result", "3:10  error  'x' is not defined  no-undef\n✖ 1 problem (1 error, 0 warnings)"],
    ["a Go test failure", "--- FAIL: TestAdd (0.00s)\nFAIL\tapp/add 0.2s"],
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
    uuid?: string;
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
    const uuid = (i: number): object => (o.uuid === undefined ? {} : { uuid: `${o.uuid}-${i}` });
    writeFileSync(join(folder, `s${n}.jsonl`), lines.map((l, i) => JSON.stringify({ ...(l as object), ...uuid(i) })).join("\n") + (o.tail ?? "\n"));
  };
  const times = (k: number, text: string, o: Opts = {}): void => {
    for (let i = 0; i < k; i += 1) session([text], o);
  };

  it("reports an error from three sessions and not one from two", async () => {
    times(3, "pdftoppm is not installed");
    times(2, "bash: jq: command not found");
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ sessions: 5, toolCalls: 5, errors: 5 });
    expect(r.recurring).toEqual([
      expect.objectContaining({ tool: "Bash", example: "pdftoppm is not installed", sessions: 3, times: 3, lastSeen: "2026-12-01T10:00:00.000Z" }),
    ]);
  });

  it("groups the same error across worktrees, numbers and ids", async () => {
    session([`Error: could not read ${root}/dist/a.js (try 1, 0a1b2c3d4e)`]);
    session([`Error: could not read ${root}/.claude/worktrees/fix-x/dist/a.js (try 22, 9f8e7d6c5b)`], { cwd: join(root, ".claude", "worktrees", "fix-x") });
    session([`Error: could not read dist/a.js (try 3, ffffffffff)`]);
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ sessions: 3 }]);
  });

  it("puts every kind of approval stop in one group", async () => {
    session(["This command requires approval"]);
    session(["Contains brace with quote character (expansion obfuscation)"]);
    session(["A variable in this command can't be checked before it runs"]);
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ key: "approval", sessions: 3, times: 3 }]);
  });

  it("counts every kind of denied call in one group, apart from approvals", async () => {
    session(["Permission to use Bash with command rm -rf clientdata has been denied."]);
    session(["Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Merge]"], { tool: "mcp__ccd_pr__set_auto_merge" });
    session(["ls from 'private.txt' was blocked by a deny rule."]);
    times(3, "This command requires approval: cat clientdata");
    const r = await scanErrors(root, projects);
    expect(r.recurring).toMatchObject([
      { key: "approval", sessions: 3, example: "" },
      { key: "denied", sessions: 3, example: "" },
    ]);
    expect(JSON.stringify(r)).not.toContain("clientdata");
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
    expect(r.recurring).toMatchObject([{ tool: "Claude app, pull requests" }]);
  });

  it("leaves out a deleted folder it can no longer check, but not a deleted worktree", async () => {
    times(3, "bash: jq: command not found", { cwd: join(root, "gone") });
    expect(await scanErrors(root, projects)).toMatchObject({ sessions: 0 });
    times(3, "bash: jq: command not found", { cwd: join(root, ".claude", "worktrees", "old", "src") });
    expect(await scanErrors(root, projects)).toMatchObject({ sessions: 3 });
  });

  it("counts a call once when a resumed session copied it", async () => {
    times(3, "bash: jq: command not found", { id: "same" });
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ toolCalls: 1, errors: 1, recurring: [] });
  });

  it("leaves out a neighbour with the same prefix, subagents and headless runs", async () => {
    times(3, "bash: jq: command not found", { cwd: `${root}-api` });
    times(3, "bash: jq: command not found", { sidechain: true });
    times(3, "bash: jq: command not found", { entrypoint: "sdk-cli" });
    const r = await scanErrors(root, projects);
    expect(r).toMatchObject({ sessions: 0, toolCalls: 0, recurring: [] });
  });

  it("skips a broken line and keeps the rest", async () => {
    times(3, "bash: jq: command not found", { tail: '\n{"type":"assist' });
    expect((await scanErrors(root, projects)).recurring).toMatchObject([{ sessions: 3 }]);
  });

  it("keeps details and tool names out of everything it returns", async () => {
    times(3, "Error: customer Ana Petrovic was not found in clientB", { tool: "mcp__clientB-crm__lookup" });
    const r = await scanErrors(root, projects);
    expect(r.recurring).toMatchObject([{ tool: "a connected tool", sessions: 3 }]);
    expect(JSON.stringify(r)).not.toMatch(/ana|petrovic|clientB/i);
  });

  it.each([["", "vendor/clientB"], [", however deep", "a/b/c/d/e/f/clientB"]])("leaves out a separate project kept inside this one%s", async (_name, path) => {
    mkdirSync(join(root, path, ".git"), { recursive: true });
    mkdirSync(join(root, path, "src"));
    times(3, "bash: jq: command not found", { cwd: join(root, path, "src") });
    expect(await scanErrors(root, projects)).toMatchObject({ sessions: 0, recurring: [] });
  });

  it("shows ten at most, most sessions first", async () => {
    const commands = "awk aws brew bun cargo curl docker gh git go java jq".split(" ");
    commands.forEach((c, i) => times(i === 11 ? 4 : 3, `bash: ${c}: command not found`));
    const { recurring: r, recurringTotal } = await scanErrors(root, projects);
    expect(recurringTotal).toBe(12);
    expect(r).toHaveLength(10);
    expect(r[0]).toMatchObject({ sessions: 4, example: "command not found: jq" });
  });

  it("stays fast on a very long line", async () => {
    session([`Error: ${"a.b-".repeat(25_000)}`]);
    const start = Date.now();
    await scanErrors(root, projects);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("doesn't count a copy of a session as another session", async () => {
    for (let i = 0; i < 3; i += 1) session(["bash: jq: command not found"], { id: "same", uuid: "u1" });
    expect(await scanErrors(root, projects)).toMatchObject({ sessions: 1, errors: 1 });
  });

  it("returns an empty scan when there is no transcript folder", async () => {
    expect(await scanErrors(root, join(dir, "nope"))).toMatchObject({ sessions: 0, from: null, to: null, recurring: [] });
  });
});
