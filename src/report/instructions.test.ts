import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSegment } from "../pipeline/projects.js";
import { measureInstructions } from "./instructions.js";

let dir: string;
let root: string;
let home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-instr-"));
  root = join(dir, "app");
  home = join(dir, "home");
  mkdirSync(root);
  mkdirSync(home);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const labels = (): string[] => measureInstructions(root, home).map((f) => f.label);

describe("measureInstructions", () => {
  it("counts everything Claude Code loads at the start, largest first", () => {
    put(join(root, "CLAUDE.md"), "a".repeat(400));
    put(join(root, ".claude", "CLAUDE.md"), "b".repeat(300));
    put(join(root, "CLAUDE.local.md"), "c".repeat(200));
    put(join(root, ".claude", "rules", "api.md"), "d".repeat(100));
    put(join(home, ".claude", "CLAUDE.md"), "e".repeat(40));
    put(join(home, ".claude", "projects", encodeSegment(root), "memory", "MEMORY.md"), "f".repeat(20));
    const files = measureInstructions(root, home);
    expect(files.map((f) => [f.label, f.bytes, f.tokens])).toEqual([
      ["CLAUDE.md", 400, 100],
      [".claude/CLAUDE.md", 300, 75],
      ["CLAUDE.local.md", 200, 50],
      [".claude/rules/api.md", 100, 25],
      ["~/.claude/CLAUDE.md", 40, 10],
      ["MEMORY.md (this computer)", 20, 5],
    ]);
  });

  it("leaves out rules that load only for some files", () => {
    put(join(root, ".claude", "rules", "web.md"), "---\npaths:\n  - src/**\n---\nx");
    expect(labels()).toEqual([]);
  });

  it("follows imports once, and not inside code", () => {
    put(join(root, "CLAUDE.md"), "See @docs/a.md and `@docs/code.md`\n```\n@docs/fence.md\n```\nmail me@docs/mail.md");
    put(join(root, "docs", "a.md"), "@../CLAUDE.md @b.md.");
    put(join(root, "docs", "b.md"), "b");
    for (const n of ["code", "fence", "mail"]) put(join(root, "docs", `${n}.md`), "no");
    expect(labels().sort()).toEqual(["CLAUDE.md", "docs/a.md", "docs/b.md"]);
  });

  it("stops after four levels of imports", () => {
    put(join(root, "CLAUDE.md"), "@1.md");
    for (let i = 1; i <= 6; i += 1) put(join(root, `${i}.md`), `@${i + 1}.md`);
    expect(labels().sort()).toEqual(["1.md", "2.md", "3.md", "4.md", "CLAUDE.md"]);
  });

  it("doesn't count comments, which are removed before loading", () => {
    put(join(root, "CLAUDE.md"), "keep\n<!-- a\nlong note -->\n```\n<!-- code -->\n```\n");
    expect(measureInstructions(root, home)[0]?.bytes).toBe("keep\n```\n<!-- code -->\n```\n".length);
  });

  it("counts a parent folder's CLAUDE.md and the user's own rules", () => {
    put(join(dir, "CLAUDE.md"), "parent");
    put(join(home, ".claude", "rules", "me.md"), "me");
    expect(labels()).toEqual(["CLAUDE.md in a parent folder", "a personal rule file"]);
  });

  it("counts AGENTS.md only when there is no CLAUDE.md", () => {
    put(join(root, "AGENTS.md"), "agents");
    put(join(home, ".claude", "CLAUDE.md"), "me");
    expect(labels()).toEqual(["AGENTS.md", "~/.claude/CLAUDE.md"]);
    put(join(root, "CLAUDE.md"), "claude");
    expect(labels()).toEqual(["CLAUDE.md", "~/.claude/CLAUDE.md"]);
  });

  it("reads the worktree the user is in, and the main checkout for files git ignores", () => {
    const tree = join(root, ".claude", "worktrees", "fix");
    put(join(root, "CLAUDE.md"), "old and long");
    put(join(root, "CLAUDE.local.md"), "mine");
    put(join(tree, "CLAUDE.md"), "new");
    expect(measureInstructions(tree, home, root).map((f) => [f.label, f.bytes])).toEqual([
      ["CLAUDE.local.md", 4],
      ["CLAUDE.md", 3],
    ]);
  });

  it("doesn't name files outside the project", () => {
    put(join(root, "CLAUDE.md"), "@~/.claude/clients/clientB.md @../clientC/notes.md");
    put(join(home, ".claude", "clients", "clientB.md"), "b");
    put(join(dir, "clientC", "notes.md"), "c");
    expect(labels()).toEqual(["CLAUDE.md", "a file outside the project", "a file outside the project"]);
  });

  it("caps MEMORY.md at what loads: 200 lines or 25 KB", () => {
    const memory = join(home, ".claude", "projects", encodeSegment(root), "memory", "MEMORY.md");
    put(memory, "ab\n".repeat(500));
    expect(measureInstructions(root, home)[0]?.bytes).toBe(599);
    put(memory, "x".repeat(60_000));
    expect(measureInstructions(root, home)[0]?.bytes).toBe(25 * 1024);
  });

  it("returns nothing for a project without instructions", () => {
    expect(measureInstructions(root, home)).toEqual([]);
  });
});
