import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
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
        { ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error: true, content: "jq: command not found" }] } },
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
