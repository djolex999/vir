import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PickedLesson } from "./lessons.js";
import { HEADING, sectionIds } from "./section.js";
import { applyProject, planProject, removeProject, report, TRIAL_PROJECTS, type TrialEnv } from "./trial.js";

const INDEX = "- [A memory](a.md) — Claude's own line\n";
const FOLDER = TRIAL_PROJECTS["muninn"] ?? "";

let tmp: string;
let live: PickedLesson[];
let clock: string;
let env: TrialEnv;
let memory: string;
let index: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "vir-memory-trial-"));
  live = ["aaaa1111", "bbbb2222", "cccc3333"].map((id) => {
    const notePath = join(tmp, `${id}-note.md`);
    writeFileSync(notePath, `note ${id}\n`);
    return { id, text: `Lesson ${id}.`, notePath };
  });
  clock = "2026-12-28T09:00:00.000Z";
  env = {
    dataDir: join(tmp, "data"),
    claudeProjectsDir: join(tmp, "projects"),
    lessons: () => live,
    now: () => new Date(clock),
  };
  memory = join(env.claudeProjectsDir, FOLDER, "memory");
  index = join(memory, "MEMORY.md");
  mkdirSync(memory, { recursive: true });
  writeFileSync(index, INDEX);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const read = (p: string): string => readFileSync(p, "utf8");
const copies = (): string[] => (existsSync(join(memory, "vir")) ? readdirSync(join(memory, "vir")).sort() : []);

function dropFromPlan(id: string): void {
  const file = join(env.dataDir, "plan-muninn.md");
  writeFileSync(file, read(file).split("\n").filter((l) => !l.includes(id)).join("\n"));
}

function transcript(folder: string, sessionId: string, reply: string, loaded = HEADING): void {
  const dir = join(env.claudeProjectsDir, folder);
  mkdirSync(dir, { recursive: true });
  const base = { timestamp: "2026-12-28T10:00:00.000Z", entrypoint: "claude-desktop" };
  const lines = [
    { ...base, type: "attachment", attachment: { type: "instructions", files: [{ type: "AutoMem", content: loaded }] } },
    { ...base, type: "user", origin: { kind: "human" }, message: { role: "user", content: `prompt of ${sessionId}` } },
    { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }] } },
  ];
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  utimesSync(file, new Date(base.timestamp), new Date(base.timestamp)); // report skips files older than apply
}

describe("plan, apply, remove", () => {
  it("leaves MEMORY.md byte-identical and no vir folder", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    expect(read(index)).toContain(HEADING);
    expect(copies()).toEqual(["aaaa1111.md", "bbbb2222.md", "cccc3333.md"]);
    expect(read(join(memory, "vir", "aaaa1111.md"))).toBe("note aaaa1111\n");
    removeProject(env, "muninn");
    expect(read(index)).toBe(INDEX);
    expect(readdirSync(memory)).toEqual(["MEMORY.md"]);
  });

  it("backs up MEMORY.md before changing it", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    const [backup] = readdirSync(join(env.dataDir, "backup"));
    expect(read(join(env.dataDir, "backup", backup ?? ""))).toBe(INDEX);
  });

  it("writes only the lines left in the plan file, and copies exactly those notes", () => {
    planProject(env, "muninn", false);
    dropFromPlan("bbbb2222");
    expect(applyProject(env, "muninn")).toEqual({ written: ["aaaa1111", "cccc3333"], dropped: [] });
    expect(sectionIds(read(index))).toEqual(["aaaa1111", "cccc3333"]);
    expect(copies()).toEqual(["aaaa1111.md", "cccc3333.md"]);
  });

  it("leaves out a lesson that is no longer live and returns it as dropped", () => {
    planProject(env, "muninn", false);
    live = live.filter((l) => l.id !== "aaaa1111");
    expect(applyProject(env, "muninn")).toEqual({ written: ["bbbb2222", "cccc3333"], dropped: ["aaaa1111"] });
    expect(copies()).toEqual(["bbbb2222.md", "cccc3333.md"]);
  });

  it("changes nothing when the index would be too big", () => {
    const big = "x".repeat(22_500);
    writeFileSync(index, big);
    planProject(env, "muninn", false);
    expect(() => applyProject(env, "muninn")).toThrow("22KB");
    expect(read(index)).toBe(big);
    expect(readdirSync(memory)).toEqual(["MEMORY.md"]);
    expect(readdirSync(env.dataDir)).toEqual(["plan-muninn.md"]);
  });

  it("refuses a second apply and changes nothing", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    const before = [read(index), read(join(env.dataDir, "trial.json"))];
    clock = "2026-12-29T09:00:00.000Z";
    expect(() => applyProject(env, "muninn")).toThrow("already");
    expect([read(index), read(join(env.dataDir, "trial.json"))]).toEqual(before);
  });

  it("refuses to apply again after remove, which would lose the sessions already counted", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    removeProject(env, "muninn");
    expect(() => applyProject(env, "muninn")).toThrow("already");
    expect(read(index)).toBe(INDEX);
  });

  it("refuses to apply over a memory/vir folder it didn't create", () => {
    mkdirSync(join(memory, "vir"));
    writeFileSync(join(memory, "vir", "aaaa1111.md"), "someone else's");
    planProject(env, "muninn", false);
    expect(() => applyProject(env, "muninn")).toThrow("already exists");
    expect(read(index)).toBe(INDEX);
    expect(read(join(memory, "vir", "aaaa1111.md"))).toBe("someone else's");
  });

  it("refuses to apply when there is no MEMORY.md, or no lesson left", () => {
    planProject(env, "muninn", false);
    for (const id of ["aaaa1111", "bbbb2222", "cccc3333"]) dropFromPlan(id);
    expect(() => applyProject(env, "muninn")).toThrow("no lessons");
    rmSync(index);
    expect(() => applyProject(env, "muninn")).toThrow("no MEMORY.md");
  });

  it("remove keeps a file it didn't create in memory/vir, and lines Claude added", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    writeFileSync(join(memory, "vir", "mine.md"), "keep");
    writeFileSync(index, `${read(index)}- added by Claude\n`);
    removeProject(env, "muninn");
    expect(copies()).toEqual(["mine.md"]);
    expect(read(index)).toBe(`${INDEX}- added by Claude\n`);
  });

  it("apply keeps a memory Claude saves while it runs, and backs it up", () => {
    planProject(env, "muninn", false);
    // now() runs after apply has read the index and before it writes it.
    env.now = () => {
      if (!read(index).includes("saved meanwhile")) writeFileSync(index, `${INDEX}- saved meanwhile\n`);
      return new Date(clock);
    };
    applyProject(env, "muninn");
    expect(read(index)).toContain("- saved meanwhile\n");
    expect(sectionIds(read(index))).toHaveLength(3);
    const [backup] = readdirSync(join(env.dataDir, "backup"));
    expect(read(join(env.dataDir, "backup", backup ?? ""))).toBe(`${INDEX}- saved meanwhile\n`);
  });

  it("remove backs up the index and keeps a memory Claude wrote inside the section", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    const edited = read(index).replace("<!-- VIR:END -->", "- [New](new.md) — hook\n<!-- VIR:END -->");
    writeFileSync(index, edited);
    clock = "2026-12-30T09:00:00.000Z";
    removeProject(env, "muninn");
    expect(read(index)).toBe(`${INDEX}- [New](new.md) — hook\n`);
    const backups = readdirSync(join(env.dataDir, "backup")).sort();
    expect(backups).toHaveLength(2);
    expect(read(join(env.dataDir, "backup", backups[1] ?? ""))).toBe(edited);
  });

  it("after a failed apply, says which entry to delete to start over", () => {
    planProject(env, "muninn", false);
    rmSync(live[1]?.notePath ?? "");
    expect(() => applyProject(env, "muninn")).toThrow("ENOENT");
    expect(read(index)).toBe(INDEX);
    expect(() => applyProject(env, "muninn")).toThrow(`delete "muninn" from ${join(env.dataDir, "trial.json")}`);
  });

  it("remove changes nothing when the markers are damaged", () => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
    const damaged = read(index).replace("<!-- VIR:END -->\n", "");
    writeFileSync(index, damaged);
    expect(() => removeProject(env, "muninn")).toThrow("damaged");
    expect(read(index)).toBe(damaged);
    expect(copies()).toHaveLength(3);
  });

  it("remove refuses a project that was never applied", () => {
    expect(() => removeProject(env, "muninn")).toThrow("not applied");
  });

  it("plan won't overwrite an edited plan file without refresh", () => {
    const file = planProject(env, "muninn", false);
    dropFromPlan("bbbb2222");
    expect(() => planProject(env, "muninn", false)).toThrow("--refresh");
    expect(read(file)).not.toContain("bbbb2222");
    planProject(env, "muninn", true);
    expect(read(file)).toContain("bbbb2222");
  });

  it("refuses an unknown project", () => {
    expect(() => planProject(env, "nope", false)).toThrow("unknown project: nope");
  });
});

describe("report", () => {
  beforeEach(() => {
    planProject(env, "muninn", false);
    applyProject(env, "muninn");
  });

  it("counts a worktree session, and lists lessons missing from the index", async () => {
    transcript(`${FOLDER}--claude-worktrees-x`, "s-worktree", "Doing it that way (vir:aaaa1111).");
    transcript(FOLDER, "s-unused", "Done.");
    transcript(FOLDER, "s-bare", "vir:aaaa1111", "no section here");
    transcript("-Users-someone-else", "s-other", "vir:aaaa1111");
    writeFileSync(index, read(index).split("\n").filter((l) => !l.includes("cccc3333")).join("\n"));

    const text = await report(env);
    expect(text).toContain("Decision: running");
    expect(text).toContain("muninn: 2 sessions, 1 with a use");
    expect(text).toContain("s-worktree:aaaa1111");
    expect(text).toContain("missing from the index: cccc3333");
    expect(text).toContain("prompt of s-unused");
    expect(text).not.toContain("s-bare");
    expect(text).not.toContain("s-other");
    expect(read(join(env.dataDir, "report.md"))).toBe(text);
  });

  it("points out a memory Claude wrote inside the section", async () => {
    writeFileSync(index, read(index).replace("<!-- VIR:END -->", "- [New](new.md) — hook\n<!-- VIR:END -->"));
    expect(await report(env)).toContain("1 line(s) of Claude's own inside the section");
  });

  it("counts a session opened weeks before the trial once the lessons load in it", async () => {
    transcript(FOLDER, "s-long", "vir:aaaa1111");
    const file = join(env.claudeProjectsDir, FOLDER, "s-long.jsonl");
    const old = { timestamp: "2026-12-11T10:00:00.000Z", entrypoint: "claude-desktop", origin: { kind: "human" } };
    writeFileSync(file, `${JSON.stringify({ ...old, type: "user", message: { role: "user", content: "old" } })}\n${read(file)}`);
    utimesSync(file, new Date("2026-12-28T10:00:00.000Z"), new Date("2026-12-28T10:00:00.000Z"));
    const text = await report(env);
    expect(text).toContain("muninn: 1 sessions, 1 with a use");
  });

  it("still counts sessions from before remove", async () => {
    transcript(FOLDER, "s1", "vir:aaaa1111");
    clock = "2026-12-30T09:00:00.000Z";
    removeProject(env, "muninn");
    expect(await report(env)).toContain("muninn: 1 sessions, 1 with a use");
  });

  it("applies verdicts.json, and refuses a verdict it doesn't know", async () => {
    transcript(FOLDER, "s1", "vir:aaaa1111");
    const file = join(env.dataDir, "verdicts.json");
    writeFileSync(file, JSON.stringify({ uses: { "s1:aaaa1111": "misleading" } }));
    expect(await report(env)).toContain("Decision: pause");
    writeFileSync(file, JSON.stringify({ exclude: ["s1"] }));
    expect(await report(env)).toContain("muninn: 0 sessions");
    writeFileSync(file, JSON.stringify({ uses: { "s1:aaaa1111": "helpfull" } }));
    await expect(report(env)).rejects.toThrow("helpfull");
  });

  it("says so when the markers are damaged, and still reports", async () => {
    writeFileSync(index, read(index).replace("<!-- VIR:END -->\n", ""));
    expect(await report(env)).toContain("damaged");
  });
});
