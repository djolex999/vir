import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { encodeSegment } from "../pipeline/projects.js";
import { parseFrontmatter } from "../cli/review.js";

// What Claude Code puts in front of the model before the first prompt, every
// session. Rules from code.claude.com/docs/en/memory, read 2026-12-25.
// shortcut: a managed policy CLAUDE.md isn't counted, add it when a client has one.

export interface InstructionFile {
  label: string;
  bytes: number;
  // Characters / 4: an estimate, and the page says so.
  tokens: number;
}

const MAX_IMPORT_DEPTH = 4;
const MEMORY_LINES = 200;
const MEMORY_BYTES = 25 * 1024;

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function markdownUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".md"))
      .map((f) => join(dir, f))
      .sort();
  } catch {
    return [];
  }
}

// Block comments are removed before loading, except inside code fences.
function loaded(text: string): string {
  return text
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*\n?/gm, "")))
    .join("");
}

function parents(dir: string): string[] {
  const up = dirname(dir);
  return up === dir ? [] : [up, ...parents(up)];
}

// `@path` outside code. It has to start a word, so an email address isn't one.
function imports(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  return [...prose.matchAll(/(?:^|\s)@([\w~./-]*\w)/g)].map((m) => m[1] ?? "");
}

// `checkout` is the folder the user is in. In a worktree, files git ignores
// exist only in `main`, so those are read from there.
export function measureInstructions(checkout: string, home: string, main = checkout): InstructionFile[] {
  const dirs = parents(checkout);
  const seen = new Set<string>();
  const out: InstructionFile[] = [];
  const label = (path: string): string => {
    for (const root of [checkout, main]) {
      const inRoot = relative(root, path);
      if (!inRoot.startsWith("..") && !isAbsolute(inRoot)) return inRoot;
    }
    // Outside the project only what it is: the name can be another client's.
    if (path === join(home, ".claude", "CLAUDE.md")) return "~/.claude/CLAUDE.md";
    if (path.startsWith(join(home, ".claude", "rules"))) return "a personal rule file";
    const name = basename(path);
    return dirs.includes(dirname(path)) && /^(CLAUDE(\.local)?|AGENTS)\.md$/.test(name) ? `${name} in a parent folder` : "a file outside the project";
  };
  const push = (name: string, text: string): void => {
    out.push({ label: name, bytes: Buffer.byteLength(text), tokens: Math.round(text.length / 4) });
  };
  const add = (path: string, depth = 0): void => {
    if (seen.has(path)) return;
    const raw = read(path);
    if (raw === null) return;
    const text = loaded(raw);
    seen.add(path);
    push(label(path), text);
    if (depth >= MAX_IMPORT_DEPTH) return;
    for (const i of imports(text)) {
      add(i.startsWith("~/") ? join(home, i.slice(2)) : resolve(dirname(path), i), depth + 1);
    }
  };

  add(join(home, ".claude", "CLAUDE.md"));
  const own = (f: string): string => (existsSync(join(checkout, f)) ? join(checkout, f) : join(main, f));
  for (const f of ["CLAUDE.md", join(".claude", "CLAUDE.md"), "CLAUDE.local.md"]) {
    add(own(f));
    // A worktree under the main checkout has it as a parent folder too.
    for (const dir of dirs) if (dir !== main) add(join(dir, f));
  }
  // AGENTS.md is the fallback for a project with no CLAUDE.md of its own.
  if (![...seen].some((p) => p !== join(home, ".claude", "CLAUDE.md"))) {
    for (const f of ["AGENTS.md", join(".claude", "AGENTS.md")]) {
      add(own(f));
      for (const dir of dirs) if (dir !== main) add(join(dir, f));
    }
  }
  for (const base of [home, checkout]) {
    for (const rule of markdownUnder(join(base, ".claude", "rules"))) {
      const text = read(rule);
      if (text !== null && parseFrontmatter(text).paths === undefined) add(rule);
    }
  }
  const memory = read(join(home, ".claude", "projects", encodeSegment(main), "memory", "MEMORY.md"));
  if (memory !== null) {
    const lines = memory.split("\n").slice(0, MEMORY_LINES).join("\n");
    push("MEMORY.md (this computer)", Buffer.from(lines).subarray(0, MEMORY_BYTES).toString("utf8"));
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}
