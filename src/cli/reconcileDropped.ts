import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { Config } from "../config.js";
import { scoreSession } from "../pipeline/filter.js";
import { readTranscript, transcriptFile, transcriptReadable } from "../pipeline/transcriptFile.js";
import { resolveSource } from "../sources/registry.js";
import type { SessionSource } from "../sources/types.js";
import { sessionKeyOf, type SessionRow, type StateDb } from "../state/db.js";

export interface DroppedSessions {
  // Oldest transcript first: those are the closest to being deleted.
  sessions: SessionRow[];
  gone: number;
}

// Of the rows skipped without a reason, the ones the classifier dropped. Up to
// 0.44.1 it recorded nothing, so they look like free-filter skips; running that
// filter again tells them apart. After a retry a row holds a note or a reason,
// so a session is never offered twice.
export function findDroppedSessions(
  rows: SessionRow[],
  cfg: Pick<Config, "filterThreshold" | "workflowTranscripts">,
  db: Pick<StateDb, "hasSettledCopy">,
  sources: SessionSource[],
): DroppedSessions {
  const found: Array<{ row: SessionRow; mtime: number }> = [];
  let gone = 0;
  for (const row of rows) {
    if (!transcriptReadable(row.path)) {
      gone += 1;
      continue;
    }
    // Another copy of the session already has a note or a verdict.
    if (db.hasSettledCopy(row.path)) continue;
    try {
      // Changed since it was dropped: vir run reads the new version itself.
      const hash = createHash("sha256").update(readTranscript(row.path)).digest("hex");
      if (hash !== row.hash) continue;
      const parsed = resolveSource(sources, row.path).parse(row.path, row.hash);
      if (cfg.workflowTranscripts !== "include" && parsed.isSidechain) continue;
      if (!scoreSession(parsed, cfg.filterThreshold).passes) continue;
      found.push({ row, mtime: statSync(transcriptFile(row.path)).mtimeMs });
    } catch {
      // Unreadable or half-written: vir run skips it too.
    }
  }
  found.sort((a, b) => a.mtime - b.mtime);
  const seen = new Set<string>();
  const sessions = found.flatMap(({ row }) => {
    const key = sessionKeyOf(row.path) ?? row.path;
    if (seen.has(key)) return [];
    seen.add(key);
    return [row];
  });
  return { sessions, gone };
}
