import { describe, expect, it } from "vitest";
import { describeError, safeReference, toolLabel, WORDS } from "./describe.js";

// Built from parts so that secret scanners don't flag this file.
const HOOK = `https://hooks.${"slack"}.com/services/T0AAAAAAA/B0BBBBBBB/${"x1y2z3".repeat(4)}`;
const GITLAB = `glpat${"-"}abcDEF1234567890abcd`;
const ANTHROPIC = `sk-ant${"-"}api03-abcdefghijklmnopqrstuvwxyz123456`;

// Private text found in review, each inside an error an agent could see.
const PRIVATE: Array<[string, string[]]> = [
  [`Error: request to ${HOOK} failed`, ["slack", "T0AAAAAAA", "x1y2z3"]],
  [`Error: invalid token ${GITLAB}`, ["glpat", "abcDEF"]],
  [`Error: invalid key ${ANTHROPIC}`, ["sk-ant", "abcdef"]],
  ["Error: PGPASSWORD=abc12 failed", ["abc12"]],
  ["mysql --password hunter2hunter2 failed", ["hunter2"]],
  ["curl -u admin:Hunter2secret failed", ["admin", "Hunter2"]],
  ["error password=p@ss&word1;tail", ["p@ss", "word1"]],
  ["Error: Cookie: sid=abc123def456 invalid", ["abc123"]],
  ["Error: API key provided: abcd1234efgh5678 is invalid", ["abcd1234"]],
  ["Error: token%3Dabcdef123456 is invalid", ["abcdef123456"]],
  ["Error: connect postgres://app:s3cret@db.client.com:5432/orders failed", ["s3cret", "client", "orders"]],
  ['MongoServerError: E11000 duplicate key error collection: shop.users dup key: { name: "Ana Petrovic" }', ["Ana", "Petrovic", "shop"]],
  ["ERROR: Key (full_name)=(Ana Petrovic) already exists", ["Ana", "Petrovic"]],
  ["Error: Duplicate entry 'Ana Petrovic' for key 'name'", ["Ana", "Petrovic"]],
  ["ERROR: Failing row contains (7, Ana Petrovic, Knez Mihailova 5, 0641234567)", ["Ana", "Knez", "0641234567"]],
  ["Error: customer Ana Petrovic not found", ["Ana", "Petrovic"]],
  ["Error: no user jane@client.com", ["jane", "client"]],
  ["Error: invalid account RS35260005601001611379", ["RS35"]],
  ["Error: cannot open /Volumes/ClientB/deal/x.ts", ["Volumes", "ClientB", "deal"]],
  ["Error: cannot open C:\\Users\\ana\\clientB\\x.ts", ["ana", "clientB"]],
  ["Error: cannot open /Users/Ana Petrovic/projects/secret-deal", ["Ana", "secret-deal"]],
  ["Error: cannot read ../clientB/x", ["clientB"]],
  ["ls: /private/tmp/claude-501/-Users-jane-projects-clientB/node_modules/x: No such file or directory", ["jane", "clientB"]],
  ["bash: hunter2SECRETabc99: command not found", ["hunter2"]],
  ["Error: Cannot find module '/Users/jane/clientB/config'", ["jane", "clientB"]],
  ["PreToolUse:Bash hook error: Blocked: clientB contract", ["clientB", "contract"]],
  ["npm error code hunter2secret", ["hunter2"]],
  ["Error: customer petrovic: not found", ["petrovic", "command"]],
  ["bash: hunter2: command not found", ["hunter2"]],
  ["zsh:1: command not found: petrovic", ["petrovic"]],
  ["No module named 'petrovic'", ["petrovic"]],
  ["Error: Cannot find module 'petrovic'", ["petrovic"]],
  ["petrovic is not installed", ["petrovic"]],
  ["WARN Unsupported engine: wanted: {\"node\":\"20.x\"} (current: {\"node\":\"v22.1.0\",\"clientB\":\"1\"})", ["clientB"]],
];

// What the project itself declares.
const PACKAGES = new Set(["mongoose", "@x/shared"]);

describe("describeError", () => {
  it.each(PRIVATE)("hides the details of: %s", (line, secrets) => {
    const shown = describeError(line) ?? "";
    for (const s of secrets) expect(shown.toLowerCase()).not.toContain(s.toLowerCase());
  });

  it.each([
    ["zsh:1: command not found: pdftoppm", "command not found: pdftoppm"],
    ["-bash: jq: command not found", "command not found: jq"],
    ["/bin/sh: 1: node: not found", "command not found: node"],
    ["bash: line 3: python3: command not found", "command not found: python3"],
    ["zsh:1: command not found: ourtool", "command not found: …"],
    ["(eval):1: ======== not found", "== not found, as a shell command"],
    ["pdftoppm is not installed. Install poppler-utils (e.g. `brew install poppler`)", "pdftoppm is not installed"],
    ["Error: Cannot find module 'mongoose'", "Cannot find module 'mongoose'"],
    ["src/a.ts(3,1): error TS2307: Cannot find module '@x/shared' or its corresponding type declarations.", "Cannot find module '@x/shared'"],
    ["Error: Cannot find module './private/thing'", "Cannot find module '…'"],
    ["ModuleNotFoundError: No module named 'yaml'", "No module named yaml"],
    ["ls: apps/web/node_modules/.bin/tsc: No such file or directory", "node_modules: No such file or directory"],
    ['WARN  Unsupported engine: wanted: {"node":"20.x"} (current: {"node":"v22.23.4","pnpm":"10.6.5"})', "Unsupported engine: the project wants node 20.x"],
    ["(eval):1: no matches found: --include=*.ts", "no matches found, for a * the shell tried to expand"],
    ["npm error code E404", "npm error code E404"],
    ["Could not enable auto-merge for me/app#87: Auto merge is not allowed for this repository", "Auto merge is not allowed for this repository"],
    ["Error: listen EADDRINUSE: address already in use :::3000", "Port 3000 is already in use"],
    ["fatal: not a git repository (or any of the parent directories): .git", "fatal: not a git repository"],
    ["PreToolUse:Bash hook error: Blocked: some reason", "PreToolUse hook error"],
  ])("keeps what a known error is about: %s", (line, shown) => {
    expect(describeError(line, PACKAGES)).toBe(shown);
  });

  it("keeps the general words of any other error and nothing else", () => {
    expect(describeError("Error: Duplicate entry 'Ana' for key 'name_1'")).toBe("Error: duplicate entry … for key …");
  });

  it("shows only words from the list when no known error matches", () => {
    const line = "Error: the file Zanzibar quux could not be read because 12 kumquats failed";
    for (const w of (describeError(line) ?? "").toLowerCase().match(/[a-z']+/g) ?? []) expect(WORDS.has(w)).toBe(true);
  });

  it.each([
    ["a file that isn't there, which is how agents look around", "ls: docs/x.md: No such file or directory"],
    ["the same in lower case", "zsh: no such file or directory: ./x"],
    ["text too specific to say anything about", "Use BLOCKED if you cannot complete Zork. Use NEEDS_CONTEXT if Frobnicate wants"],
  ])("drops %s", (_name, line) => {
    expect(describeError(line)).toBeNull();
  });

  it("stays fast on long hostile text", () => {
    const start = Date.now();
    for (const t of ["token", "a.b-", "Error: ", "' ", "node_modules/", "={"]) describeError(t.repeat(30_000));
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe("toolLabel", () => {
  it.each([
    ["Bash", "Bash"],
    ["Read", "Read"],
    ["mcp__ccd_pr__set_auto_merge", "Claude app, pull requests"],
    ["mcp__clientB-crm__lookup", "a connected tool"],
    ["clientB", "another tool"],
  ])("%s is shown as %s", (name, label) => {
    expect(toolLabel(name)).toBe(label);
  });
});

describe("safeReference", () => {
  it.each(["src/a.ts", "npm run build", "server/evals/vece/inputs/", "@anthropic-ai/sdk", "vir notes", "process.env.PORT", 'no "tsc" script in package.json', "deleted in d4da58a (2026-07-22)"])("keeps %s", (s) => {
    expect(safeReference(s)).toBe(s);
  });

  it.each([`src/${ANTHROPIC}.ts`, `x ${GITLAB}`, "DB_PASSWORD=abc12", "https://x.com/a?b=c", "jane@client.com", "/Users/jane/x", "~/clientB/x", "x".repeat(200)])("hides %s", (s) => {
    expect(safeReference(s)).toBe("…");
  });
});
