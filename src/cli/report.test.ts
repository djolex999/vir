import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIR_DIR } from "../config.js";
import { encodeSegment } from "../pipeline/projects.js";
import { REPORTS_DIR, reportCommand } from "./report.js";

const PROJECTS = join(homedir(), ".claude", "projects");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "my-app-"));
});
afterEach(() => {
  for (const d of [root, VIR_DIR, PROJECTS]) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const run = async (path: string, open = true) => {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
  const opener = vi.fn(async () => true);
  await reportCommand(path, { open }, opener);
  return { out: out.join("\n"), opener };
};
const sessions = (n: number): void => {
  const dir = join(PROJECTS, encodeSegment(root));
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i += 1) {
    const base = { cwd: root, timestamp: "2026-12-01T10:00:00.000Z" };
    writeFileSync(
      join(dir, `s${i}.jsonl`),
      [
        { ...base, type: "user", message: { content: "hi" } },
        { ...base, type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: "Bash" }] } },
        { ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error: true, content: "bash: jq: command not found" }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );
  }
};

describe("vir report", () => {
  it("works on a computer where vir was never set up, outside git", async () => {
    sessions(3);
    const { opener } = await run(root);
    const [project] = readdirSync(REPORTS_DIR);
    const dir = join(REPORTS_DIR, project!);
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^\d{4}-\d\d-\d\d\.html$/);
    expect(readFileSync(join(dir, files[0]!), "utf8")).toContain("1 error keeps coming back");
    expect(JSON.parse(readFileSync(join(dir, files[1]!), "utf8"))).toMatchObject({ scan: { sessions: 3, recurring: [{ sessions: 3 }] } });
    expect(statSync(join(dir, files[0]!)).mode & 0o777).toBe(0o600);
    expect(opener).toHaveBeenCalledWith(join(dir, files[0]!));
  });

  it("keeps two projects with the same folder name apart", async () => {
    const parent = root;
    for (const client of ["a", "b"]) {
      root = join(parent, client, "web");
      mkdirSync(root, { recursive: true });
      sessions(client === "a" ? 1 : 2);
      await run(root, false);
    }
    root = parent;
    const dirs = readdirSync(REPORTS_DIR);
    expect(dirs).toHaveLength(2);
    expect(dirs.every((d) => /^web-[0-9a-f]{8}$/.test(d))).toBe(true);
  });

  it("names a project whose folder has no Latin letters", async () => {
    const parent = root;
    root = join(parent, "проект");
    mkdirSync(root);
    sessions(1);
    const { opener } = await run(root);
    const page = (opener.mock.calls as unknown as string[][])[0]![0]!;
    root = parent;
    expect(page).toMatch(/reports\/project-[0-9a-f]{8}\//);
    expect(readFileSync(page, "utf8")).toContain("in проект</h1>");
  });

  it("writes no key from CLAUDE.md to the page or the JSON", async () => {
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "CLAUDE.md"), `Read \`src/${key}.ts\` first.`);
    sessions(1);
    await run(root, false);
    const dir = join(REPORTS_DIR, readdirSync(REPORTS_DIR)[0]!);
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text).not.toContain("abcdefghijkl");
    }
  });

  it("keeps the names of Claude Code's own files", async () => {
    mkdirSync(join(homedir(), ".claude"), { recursive: true });
    writeFileSync(join(homedir(), ".claude", "CLAUDE.md"), "me");
    sessions(1);
    const { opener } = await run(root);
    const page = (opener.mock.calls as unknown as string[][])[0]![0]!;
    rmSync(join(homedir(), ".claude", "CLAUDE.md"));
    expect(readFileSync(page, "utf8")).toContain("~/.claude/CLAUDE.md");
  });

  it.each([["the home folder", () => homedir()], ["a folder above it", () => dirname(homedir())]])("refuses %s", async (_name, path) => {
    expect((await run(path())).out).toContain("inside a project");
    expect(process.exitCode).toBe(1);
  });

  it("refuses a project whose git folder is the home folder", async () => {
    mkdirSync(join(homedir(), "code"), { recursive: true });
    execFileSync("git", ["init", "-q", homedir()]);
    try {
      expect((await run(join(homedir(), "code"))).out).toContain("inside a project");
      expect(process.exitCode).toBe(1);
    } finally {
      for (const d of [".git", "code"]) rmSync(join(homedir(), d), { recursive: true, force: true });
    }
  });

  it("refuses a plain folder that holds several projects", async () => {
    mkdirSync(join(root, "clients", "a", ".git"), { recursive: true });
    sessions(3);
    expect((await run(root)).out).toContain("holds other projects");
    expect(process.exitCode).toBe(1);
  });

  it("doesn't open the page with --no-open", async () => {
    sessions(1);
    expect((await run(root, false)).opener).not.toHaveBeenCalled();
  });

  it("says so and writes nothing when the project has no sessions", async () => {
    const { out } = await run(root);
    expect(out).toContain("no Claude Code sessions found");
    expect(process.exitCode).toBe(1);
    expect(() => readdirSync(REPORTS_DIR)).toThrow();
  });

  it("rejects a path that isn't a folder", async () => {
    expect((await run(join(root, "nope"))).out).toContain("not a directory");
    expect(process.exitCode).toBe(1);
  });
});
