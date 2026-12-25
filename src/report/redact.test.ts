import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redact } from "./redact.js";

describe("redact", () => {
  it.each([
    ["a URL token", "GET /a?token=abcdef1234567890abcd&x=1", "abcdef1234567890abcd"],
    ["a lower-case password", "login failed password=hunter2hunter2", "hunter2hunter2"],
    ["a header key", "X-Api-Key: 0123456789abcdef", "0123456789abcdef"],
    ["basic auth", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["a quoted secret", '{"client_secret": "zxcvbnm123"}', "zxcvbnm123"],
    ["a long opaque string", "bad value 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e", "9f8a7b6c5d4e3f2a"],
    ["an email", "no user jane@client.com", "jane@client.com"],
    ["a phone number", "duplicate key +381 64 123 4567", "64 123 4567"],
    ["an IBAN", "invalid account RS35260005601001611379", "RS35260005601001611379"],
    ["a Claude temp path", "ls: /private/tmp/claude-501/-Users-jane-projects-clientB/x: No such file", "clientB"],
    ["another user's home", "ls: /Users/jane/work/a.ts: No such file", "jane"],
    ["another project in this home", `ls: ${join(homedir(), "projects", "clientB", "a.ts")}: No such file`, "clientB"],
  ])("removes %s", (_name, text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });

  it.each([
    "zsh:1: command not found: pdftoppm",
    "src/a.ts(3,1): error TS2307: Cannot find module '@x/y'",
    'WARN  Unsupported engine: wanted: {"node":"20.x"} (current: {"node":"v22.23.4","pnpm":"10.6.5"})',
    "ls: apps/frontend/node_modules/.bin/tsc: No such file or directory",
    "Could not enable auto-merge for me/app#87: Auto merge is not allowed for this repository",
  ])("leaves an ordinary error alone: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("keeps the file name of a path it shortens", () => {
    expect(redact(`ls: ${join(homedir(), "projects", "clientB", "a.ts")}: No such file`)).toBe("ls: ~/…/a.ts: No such file");
  });
});
