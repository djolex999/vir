import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gitTopLevel, mainCheckout } from "../drift/codeIndex.js";

// One report is about one project. These rules keep a second one out of it.

export class ReportScopeError extends Error {}

const MAX_DEPTH = 4;
const MAX_FOLDERS = 5_000;

// Projects with their own .git folder inside this one. A worktree or submodule
// has a .git file instead, and belongs to it.
export function nestedProjects(root: string): string[] {
  const found: string[] = [];
  let left = MAX_FOLDERS;
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".git" || e.name === "node_modules" || left <= 0) continue;
      left -= 1;
      const path = join(dir, e.name);
      const git = join(path, ".git");
      if (existsSync(git) && statSync(git).isDirectory()) found.push(path);
      else if (depth < MAX_DEPTH) walk(path, depth + 1);
    }
  };
  walk(root, 1);
  return found;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// checkout: where the user is, for the docs. root: the main checkout, whose
// folder the sessions and private instruction files belong to.
export function resolveScope(path: string): { checkout: string; root: string } {
  const top = gitTopLevel(path);
  const checkout = top ?? path;
  const root = mainCheckout(checkout) ?? checkout;
  // The project it resolves to, not the folder typed: a home folder kept in
  // git owns every folder under it.
  const base = real(root);
  if (`${real(homedir())}/`.startsWith(base.endsWith("/") ? base : `${base}/`)) {
    throw new ReportScopeError("run it inside a project: this folder belongs to your home folder or one above it");
  }
  if (top === null && nestedProjects(root).length > 0) {
    throw new ReportScopeError("this folder holds other projects: run it inside one of them");
  }
  return { checkout, root };
}
