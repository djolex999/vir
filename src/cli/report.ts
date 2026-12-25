import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { VIR_DIR, ensureVirDir, writePrivateFile } from "../config.js";
import { collapseHome } from "../diagnostics/doctor.js";
import { gatherReport } from "../report/gather.js";
import { renderReport } from "../report/render.js";
import * as ui from "../ui/display.js";
import { openFile } from "./ui.js";

// Not in the vault, which may be synced: the page quotes the project's sessions.
export const REPORTS_DIR = join(VIR_DIR, "reports");

export async function reportCommand(
  path: string | undefined,
  opts: { open: boolean },
  open: (path: string) => Promise<boolean> = openFile,
): Promise<void> {
  const target = resolve(path ?? process.cwd());
  const fail = (msg: string): void => {
    ui.row(ui.errorColor(ui.CROSS), ui.text(msg));
    process.exitCode = 1;
  };
  if (!existsSync(target) || !statSync(target).isDirectory()) return fail(`not a directory: ${target}`);

  if (`${homedir()}/`.startsWith(target.endsWith("/") ? target : `${target}/`)) {
    return fail("run it inside a project, not in your home folder or above it");
  }

  const sp = ui.spinner("reading sessions").start();
  let data;
  try {
    data = await gatherReport(target);
  } finally {
    sp.stop();
  }
  if (data.scan.sessions === 0) return fail(`no Claude Code sessions found for ${data.project} on this computer`);

  ensureVirDir();
  const dir = join(REPORTS_DIR, data.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const d = new Date(data.generatedAt);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const page = join(dir, `${stamp}.html`);
  writePrivateFile(page, renderReport(data));
  writePrivateFile(join(dir, `${stamp}.json`), `${JSON.stringify(data, null, 2)}\n`);

  ui.row(ui.success(ui.CHECK), ui.text(collapseHome(page)));
  if ((data.behind ?? 0) > 0) {
    ui.row(ui.warn(ui.WARN_GLYPH), ui.text(`this checkout is ${data.behind} commit(s) behind the main branch: update it for current instructions`));
  }
  ui.line(ui.dim("  read it before you share it: it quotes your sessions"));
  if (opts.open && !(await open(page))) ui.line(ui.dim("  no browser opener found: open it yourself"));
}
