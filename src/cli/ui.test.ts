import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VIR_DIR } from "../config.js";
import { openFile, UI_PAGE_PATH, uiCommand } from "./ui.js";

const page = "<!doctype html><p>page</p>";
const gather = vi.hoisted(() => ({ gatherDashboard: vi.fn(async () => ({})) }));
vi.mock("../dashboard/gather.js", () => gather);
vi.mock("../dashboard/render.js", () => ({ renderDashboard: () => page }));

afterEach(() => {
  rmSync(VIR_DIR, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

const run = async (opts: { open: boolean }, opened = true) => {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
  const open = vi.fn(async () => opened);
  await uiCommand(opts, open);
  return { out: out.join("\n"), open };
};

describe("vir ui", () => {
  it("writes the page to ~/.vir/ui.html, prints the path and opens it", async () => {
    const { out, open } = await run({ open: true });
    expect(UI_PAGE_PATH).toBe(join(homedir(), ".vir", "ui.html"));
    expect(readFileSync(UI_PAGE_PATH, "utf8")).toBe(page);
    expect(out).toContain("~/.vir/ui.html");
    expect(open).toHaveBeenCalledWith(UI_PAGE_PATH);
  });

  it("keeps the page owner-only, even over a file that wasn't", async () => {
    mkdirSync(VIR_DIR, { recursive: true });
    writeFileSync(UI_PAGE_PATH, "old");
    chmodSync(UI_PAGE_PATH, 0o644);
    await run({ open: false });
    expect(statSync(UI_PAGE_PATH).mode & 0o777).toBe(0o600);
    expect(statSync(VIR_DIR).mode & 0o777).toBe(0o700);
  });

  it("doesn't open anything with --no-open", async () => {
    const { out, open } = await run({ open: false });
    expect(open).not.toHaveBeenCalled();
    expect(out).toContain("~/.vir/ui.html");
  });

  it("says to open the file yourself when no opener works, and still succeeds", async () => {
    const { out } = await run({ open: true }, false);
    expect(out).toMatch(/open it yourself/i);
    expect(process.exitCode).toBeUndefined();
  });
});

describe("openFile", () => {
  it("hands the path to the opener as one argument, with no shell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vir-opener-"));
    const opener = join(dir, "opener");
    const got = join(dir, "got");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s|%s' "$#" "$1" > '${got}.tmp' && mv '${got}.tmp' '${got}'\n`);
    chmodSync(opener, 0o755);
    expect(await openFile("/a b/$(touch x).html", opener)).toBe(true);
    await vi.waitFor(() => expect(existsSync(got)).toBe(true), { timeout: 3000 });
    expect(readFileSync(got, "utf8")).toBe("1|/a b/$(touch x).html");
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports a missing opener instead of throwing", async () => {
    expect(await openFile("/x.html", "vir-no-such-opener")).toBe(false);
  });
});
