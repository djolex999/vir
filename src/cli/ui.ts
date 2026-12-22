import { spawn } from "node:child_process";
import { join } from "node:path";
import { VIR_DIR, ensureVirDir, writePrivateFile } from "../config.js";
import { gatherDashboard } from "../dashboard/gather.js";
import { renderDashboard } from "../dashboard/render.js";
import { collapseHome } from "../diagnostics/doctor.js";
import * as ui from "../ui/display.js";

// Not in the vault: that may be synced or pushed, and the page holds project
// names and queries.
export const UI_PAGE_PATH = join(VIR_DIR, "ui.html");

// Resolves once the opener has started (or failed to). Detached, so closing the
// terminal doesn't close it; an argument list, so no shell sees the path.
export function openFile(
  path: string,
  opener = process.platform === "darwin" ? "open" : "xdg-open",
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(opener, [path], { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

export async function uiCommand(
  opts: { open: boolean },
  open: (path: string) => Promise<boolean> = openFile,
): Promise<void> {
  const sp = ui.spinner("checking connections").start();
  try {
    const html = renderDashboard(await gatherDashboard());
    ensureVirDir();
    writePrivateFile(UI_PAGE_PATH, html);
  } finally {
    sp.stop();
  }
  ui.row(ui.success(ui.CHECK), ui.text(collapseHome(UI_PAGE_PATH)));
  if (opts.open && !(await open(UI_PAGE_PATH))) {
    ui.line(ui.dim("  no browser opener found: open it yourself"));
  }
}
