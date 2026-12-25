import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ReportScopeError, resolveScope } from "./scope.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-scope-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("refuses a plain folder with a project at any depth", () => {
  mkdirSync(join(dir, "a", "b", "c", "d", "e", "clientB", ".git"), { recursive: true });
  expect(() => resolveScope(dir)).toThrow(/holds other projects/);
});

it("refuses a plain folder too big to check", () => {
  for (let i = 0; i < 30; i += 1) mkdirSync(join(dir, `f${i}`));
  expect(() => resolveScope(dir, 20)).toThrow(ReportScopeError);
  expect(resolveScope(dir, 40).root).toBe(dir);
});
