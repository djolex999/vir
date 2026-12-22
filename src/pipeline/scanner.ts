import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface DiscoveredSession {
  path: string;
  // "" when scanned with { hash: false }.
  hash: string;
  size: number;
}

export function hashFile(path: string): string {
  const data = readFileSync(path);
  return createHash("sha256").update(data).digest("hex");
}

// hash: false skips reading every transcript, for reports that only need paths
// and sizes. Unreadable files are left out either way.
export interface ScanOptions {
  hash?: boolean;
}

export function scanSessions(projectsDir: string, opts: ScanOptions = {}): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  walk(projectsDir, out, opts.hash ?? true);
  return out;
}

function walk(dir: string, acc: DiscoveredSession[], hash: boolean): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walk(full, acc, hash);
    } else if (st.isFile() && name.endsWith(".jsonl")) {
      try {
        if (!hash) accessSync(full, constants.R_OK);
        acc.push({
          path: full,
          hash: hash ? hashFile(full) : "",
          size: st.size,
        });
      } catch {
        // unreadable file - skip
      }
    }
  }
}
