import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readTranscript, ZST, zstdSupported, zstTranscriptSize } from "./transcriptFile.js";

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

export interface ScanOptions {
  // false skips reading every transcript, for reports that only need paths and
  // sizes. Unreadable files are left out either way.
  hash?: boolean;
  // Also take `X.jsonl.zst` (Codex), reported as `X.jsonl` with the hash and size
  // of the decompressed text, so compressing a session changes nothing here.
  zst?: boolean;
}

export function scanSessions(projectsDir: string, opts: ScanOptions = {}): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  walk(projectsDir, out, opts.hash ?? true, opts.zst === true && zstdSupported);
  return out;
}

function walk(dir: string, acc: DiscoveredSession[], hash: boolean, zst: boolean): void {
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
      walk(full, acc, hash, zst);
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
    } else if (zst && st.isFile() && name.endsWith(`.jsonl${ZST}`)) {
      const path = full.slice(0, -ZST.length);
      if (entries.includes(name.slice(0, -ZST.length))) continue; // the plain file wins
      try {
        if (!hash) {
          acc.push({ path, hash: "", size: zstTranscriptSize(path) });
          continue;
        }
        const data = readTranscript(path);
        acc.push({ path, hash: createHash("sha256").update(data).digest("hex"), size: data.length });
      } catch {
        // corrupt or truncated - skip
      }
    }
  }
}
