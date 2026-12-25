import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listFiles } from "./codeIndex.js";

it("ends when folders outside git link back to their parent", () => {
  const dir = mkdtempSync(join(tmpdir(), "vir-links-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "");
    symlinkSync(dir, join(dir, "src", "back"));
    expect(listFiles(dir)).toEqual([join("src", "a.ts")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
