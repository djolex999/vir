import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexInstallSnippet, installToCodex, isInstalled, mcpRegistration } from "./install.js";

describe("vir mcp install --target codex", () => {
  it("prints the Codex MCP config without touching any file", () => {
    const out: string[] = [];
    installToCodex((s) => out.push(s));
    const text = out.join("\n");
    expect(text).toContain('[mcp_servers.vir]\ncommand = "vir"\nargs = ["mcp"]');
    expect(text).toContain("~/.codex/config.toml");
  });

  // Verified 2026-10-07 (codex-cli 0.160.1): writes exactly the block above.
  it("offers Codex's own CLI as the one-liner", () => {
    expect(codexInstallSnippet()).toContain("codex mcp add vir -- vir mcp");
    expect(codexInstallSnippet()).not.toMatch(/unverified/i);
  });
});

describe("mcpRegistration", () => {
  const realPath = process.env.PATH;
  let bin: string;

  // A stand-in `claude` on PATH, so the real spawn and parsing run.
  const fakeClaude = (script: string): void => {
    const file = join(bin, "claude");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
  };

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "vir-fake-claude-"));
    process.env.PATH = `${bin}:/usr/bin:/bin`;
  });
  afterEach(() => {
    process.env.PATH = realPath;
    rmSync(bin, { recursive: true, force: true });
  });

  it.each([
    ["Claude Code knows vir", '[ "$*" = "mcp get vir" ] && echo "vir:"', "registered"],
    ["it doesn't", `echo 'No MCP server named "vir".' >&2; exit 1`, "not-registered"],
    ["the command fails for another reason", "echo 'boom' >&2; exit 1", "unknown"],
  ])("when %s", async (_name, script, expected) => {
    fakeClaude(script);
    expect(await mcpRegistration()).toBe(expected);
    expect(await isInstalled()).toBe(expected === "registered");
  });

  it("is not registered when Claude Code isn't installed", async () => {
    process.env.PATH = bin;
    expect(await mcpRegistration()).toBe("not-registered");
    expect(await isInstalled()).toBe(false);
  });

  it("is unknown when the command outlasts the timeout", async () => {
    fakeClaude("exec sleep 5");
    expect(await mcpRegistration(200)).toBe("unknown");
  });
});
