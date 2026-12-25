import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gitTopLevel, mainCheckout } from "../drift/codeIndex.js";

// One report is about one project. These rules keep a second one out of it.

export class ReportScopeError extends Error {}

const MAX_FOLDERS = 20_000;

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
// A worktree or a submodule has a .git file instead, and belongs to its project.
const isProject = (dir: string): boolean => isDir(join(dir, ".git"));

// Whether work done in `cwd` was on the project at `root`. Looks up from the
// folder, so depth doesn't matter. A deleted folder can't be checked and is left
// out, except a worktree: those are deleted all the time.
export function belongsTo(root: string): (cwd: string) => boolean {
  const known = new Map<string, boolean>();
  return (cwd) => {
    const cached = known.get(cwd);
    if (cached !== undefined) return cached;
    const answer = ((): boolean => {
      if (cwd === root) return true;
      if (!cwd.startsWith(`${root}/`)) return false;
      const worktree = /^(\.claude\/worktrees|\.worktrees)\/[^/]+/.exec(cwd.slice(root.length + 1));
      if (!isDir(cwd) && worktree === null) return false;
      for (let dir = cwd; dir !== root; dir = dirname(dir)) if (isProject(dir)) return false;
      return true;
    })();
    known.set(cwd, answer);
    return answer;
  };
}

// A folder outside git: does it hold projects? "too big" when it can't tell.
function holdsProjects(root: string, max: number): boolean | "too big" {
  const queue = [root];
  for (let i = 0; i < queue.length; i += 1) {
    if (i >= max) return "too big";
    const dir = queue[i] ?? root;
    if (dir !== root && isProject(dir)) return true;
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && e.name !== "node_modules") queue.push(join(dir, e.name));
      }
    } catch {
      // Unreadable: nothing in it can have been worked on.
    }
  }
  return false;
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
export function resolveScope(path: string, maxFolders = MAX_FOLDERS): { checkout: string; root: string } {
  const top = gitTopLevel(path);
  const checkout = top ?? path;
  const root = mainCheckout(checkout) ?? checkout;
  // The project it resolves to, not the folder typed: a home folder kept in
  // git owns every folder under it.
  const base = real(root);
  if (`${real(homedir())}/`.startsWith(base.endsWith("/") ? base : `${base}/`)) {
    throw new ReportScopeError("run it inside a project: this folder belongs to your home folder or one above it");
  }
  const holds = top === null && holdsProjects(root, maxFolders);
  if (holds === true) throw new ReportScopeError("this folder holds other projects: run it inside one of them");
  if (holds === "too big") throw new ReportScopeError("this folder isn't a git project and is too big to check: run it inside a project");
  return { checkout, root };
}
