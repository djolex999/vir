import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readTranscript, ZST, zstdSupported } from "./transcriptFile.js";

export interface DiscoveredSession {
  path: string;
  hash: string;
  size: number;
}

export function hashFile(path: string): string {
  const data = readFileSync(path);
  return createHash("sha256").update(data).digest("hex");
}

// `zst`: also take `X.jsonl.zst` (Codex), reported as `X.jsonl` with the hash and
// size of the decompressed text, so compressing a session changes nothing here.
export function scanSessions(projectsDir: string, opts: { zst?: boolean } = {}): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  walk(projectsDir, out, opts.zst === true && zstdSupported);
  return out;
}

function walk(dir: string, acc: DiscoveredSession[], zst: boolean): void {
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
      walk(full, acc, zst);
    } else if (st.isFile() && name.endsWith(".jsonl")) {
      try {
        acc.push({
          path: full,
          hash: hashFile(full),
          size: st.size,
        });
      } catch {
        // unreadable file - skip
      }
    } else if (zst && st.isFile() && name.endsWith(`.jsonl${ZST}`)) {
      const path = full.slice(0, -ZST.length);
      if (entries.includes(name.slice(0, -ZST.length))) continue; // the plain file wins
      try {
        const data = readTranscript(path);
        acc.push({ path, hash: createHash("sha256").update(data).digest("hex"), size: data.length });
      } catch {
        // corrupt or truncated - skip
      }
    }
  }
}
