import { loadConfig } from "../config.js";
import { linkGalaxies } from "../ingest/connections.js";
import { VaultWriter } from "../pipeline/writer.js";
import { StateDb } from "../state/db.js";
import * as ui from "../ui/display.js";
import { withPipelineLock } from "./guards.js";

export async function bridgesCommand(opts: { dryRun?: boolean }): Promise<void> {
  const cfg = loadConfig();
  await withPipelineLock(async () => {
    const db = new StateDb();
    try {
      const { bridges, updated } = linkGalaxies(db, new VaultWriter(cfg, db), { dry: opts.dryRun === true });
      for (const b of bridges) ui.line(`  ${b.strength.toFixed(2)}  ${b.from}  ${ui.dim("->")}  ${b.to}`);
      ui.line(`${bridges.length} bridge(s), ${updated} note file(s) ${opts.dryRun ? "would change" : "updated"}`);
    } finally {
      db.close();
    }
  });
}
