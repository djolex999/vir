import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSession } from "./parser.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-parser-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSession(lines: object[]): string {
  const path = join(dir, "session.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
  return path;
}

describe("parseSession tool block emission", () => {
  it("emits tool_use and tool_result into transcriptText, not prose", () => {
    const path = writeSession([
      {
        type: "assistant",
        timestamp: "2026-05-01T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Let me list the files." },
            {
              type: "tool_use",
              id: "tu_1",
              name: "Bash",
              input: { command: "ls -la" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              content: "file1.txt\nfile2.txt",
            },
          ],
        },
      },
    ]);

    const parsed = parseSession(path, "hash");

    expect(parsed.toolCallCount).toBe(1);
    expect(parsed.transcriptText).toContain("[tool_use: Bash]");
    expect(parsed.transcriptText).toContain('"command":"ls -la"');
    expect(parsed.transcriptText).toContain("[tool_result: Bash]");
    expect(parsed.transcriptText).toContain("file1.txt");
    expect(parsed.transcriptText).toContain("Let me list the files.");

    // Prose fields (which feed rawSummary + the heuristic filter) stay clean.
    expect(parsed.assistantText).toBe("Let me list the files.");
    expect(parsed.assistantText).not.toContain("[tool_use");
    expect(parsed.userText).not.toContain("[tool_result");
    expect(parsed.rawSummary).not.toContain("[tool_result");
  });

  it("marks errored tool_results and resolves the tool name by id", () => {
    const path = writeSession([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_9", name: "Bash", input: {} },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_9",
              content: "command not found",
              is_error: true,
            },
          ],
        },
      },
    ]);

    const parsed = parseSession(path, "hash");
    expect(parsed.transcriptText).toContain("[tool_result: Bash ERROR]");
    expect(parsed.transcriptText).toContain("command not found");
  });

  it("falls back to 'unknown' when the tool_use_id is unseen", () => {
    const path = writeSession([
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "missing", content: "data" },
          ],
        },
      },
    ]);

    const parsed = parseSession(path, "hash");
    expect(parsed.transcriptText).toContain("[tool_result: unknown]");
  });
});

describe("parseSession — sidechain detection (backstop for the transcript filter)", () => {
  it("marks a transcript whose lines carry isSidechain: true", () => {
    const dir = mkdtempSync(join(tmpdir(), "vir-parser-"));
    const p = join(dir, "agent-a1.jsonl");
    writeFileSync(
      p,
      [
        JSON.stringify({
          isSidechain: true,
          agentId: "a1",
          type: "user",
          message: { role: "user", content: "do the thing" },
          timestamp: "2026-07-30T10:00:00Z",
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
          timestamp: "2026-07-30T10:01:00Z",
        }),
      ].join("\n"),
    );
    const parsed = parseSession(p, "h");
    rmSync(dir, { recursive: true, force: true });
    expect(parsed.isSidechain).toBe(true);
  });

  it("a normal transcript is not a sidechain", () => {
    const dir = mkdtempSync(join(tmpdir(), "vir-parser-"));
    const p = join(dir, "sess.jsonl");
    writeFileSync(
      p,
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "hi" },
        timestamp: "2026-07-30T10:00:00Z",
      }),
    );
    const parsed = parseSession(p, "h");
    rmSync(dir, { recursive: true, force: true });
    expect(parsed.isSidechain).toBe(false);
  });
});

describe("parseSession — first-user-line entrypoint (agent-transcript backstop)", () => {
  it("captures the entrypoint of the first user line", () => {
    const d = mkdtempSync(join(tmpdir(), "vir-parser-"));
    const p = join(d, "agent-a2.jsonl");
    writeFileSync(
      p,
      [
        JSON.stringify({ type: "queue-operation" }),
        JSON.stringify({
          type: "user",
          entrypoint: "sdk-py",
          message: { role: "user", content: "review" },
        }),
        JSON.stringify({
          type: "user",
          entrypoint: "cli",
          message: { role: "user", content: "later" },
        }),
      ].join("\n"),
    );
    const parsed = parseSession(p, "h");
    rmSync(d, { recursive: true, force: true });
    expect(parsed.entrypoint).toBe("sdk-py");
  });

  it("entrypoint is null when no user line carries one", () => {
    const d = mkdtempSync(join(tmpdir(), "vir-parser-"));
    const p = join(d, "sess.jsonl");
    writeFileSync(
      p,
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
    );
    const parsed = parseSession(p, "h");
    rmSync(d, { recursive: true, force: true });
    expect(parsed.entrypoint).toBeNull();
  });
});

describe("parseSession — projectSlug", () => {
  const line = {
    type: "user",
    message: { role: "user", content: "hi" },
    timestamp: "2026-07-30T10:00:00Z",
  };

  it("defaults to the transcript's parent dir name", () => {
    const sub = join(dir, "-Users-me-projects-app");
    mkdirSync(sub);
    const p = join(sub, "s.jsonl");
    writeFileSync(p, JSON.stringify(line));
    expect(parseSession(p, "h").projectSlug).toBe("-Users-me-projects-app");
  });

  it("uses the caller's decoded project name when given", () => {
    const sub = join(dir, "-Users-me-projects-app--claude-worktrees-wt-1a2b3c");
    mkdirSync(sub);
    const p = join(sub, "s.jsonl");
    writeFileSync(p, JSON.stringify(line));
    expect(parseSession(p, "h", "app").projectSlug).toBe("app");
  });
});

describe("parseSession branches", () => {
  const line = (gitBranch: unknown, text = "hi"): object => ({
    type: "user",
    timestamp: "2026-05-01T10:00:00.000Z",
    gitBranch,
    message: { role: "user", content: text },
  });

  it("collects every branch the session ran on, in first-seen order", () => {
    const path = writeSession([
      line("feat/ui-tokens-refresh"),
      line("feat/kie-flare-1k"),
      line("feat/ui-tokens-refresh"),
      line("main"),
    ]);
    expect(parseSession(path, "h").branches).toEqual([
      "feat/ui-tokens-refresh",
      "feat/kie-flare-1k",
      "main",
    ]);
  });

  // A detached HEAD names no branch, and a line without the field is not
  // evidence of any.
  it("skips detached HEAD, empty and missing values", () => {
    const path = writeSession([
      line("HEAD"),
      line(""),
      line(undefined),
      line(42),
      line("claude/audit-9882c1"),
    ]);
    expect(parseSession(path, "h").branches).toEqual(["claude/audit-9882c1"]);
  });
});

describe("parseSession models", () => {
  const assistant = (model: unknown): object => ({
    type: "assistant",
    timestamp: "2026-05-01T10:00:00.000Z",
    message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] },
  });

  it("lists the assistant models, most lines first", () => {
    const path = writeSession([
      assistant("claude-sonnet-5-5"),
      assistant("claude-opus-5-5"),
      assistant("claude-opus-5-5"),
    ]);
    expect(parseSession(path, "h").models).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  // "<synthetic>" is Claude Code's own placeholder, and a user line's model
  // field (if any) says nothing about who answered.
  it("skips <synthetic>, missing and non-assistant values", () => {
    const path = writeSession([
      assistant("<synthetic>"),
      assistant(undefined),
      assistant(42),
      { type: "user", message: { role: "user", model: "claude-haiku-5-5", content: "hi" } },
      assistant("claude-opus-5-5"),
    ]);
    expect(parseSession(path, "h").models).toEqual(["claude-opus-5-5"]);
  });
});

describe("shared helpers for other session sources", () => {
  it("exports buildRawSummary with the classify-stage layout", async () => {
    const { buildRawSummary } = await import("./parser.js");
    const s = buildRawSummary({ userText: "u", assistantText: "a", toolCallCount: 2, filesTouched: ["src/x.ts"] });
    expect(s).toBe("# User messages\nu\n\n# Assistant messages\na\n\n# Tool calls: 2\n\n# Files touched (1):\nsrc/x.ts");
  });

  it("keeps the start and the end of long text, so classify sees how it turned out", async () => {
    const { buildRawSummary } = await import("./parser.js");
    const long = (tag: string) => `${tag}-START ${"x".repeat(50_000)} ${tag}-END`;
    const s = buildRawSummary({ userText: long("U"), assistantText: long("A"), toolCallCount: 0, filesTouched: [] });
    for (const mark of ["U-START", "U-END", "A-START", "A-END"]) expect(s).toContain(mark);
    expect(s).toMatch(/\[\d+ chars cut\]/);
    expect(s.length).toBeLessThan(12_300);
  });

  it.each([
    ["an API key", "sk-ant-api03-" + "Ab1".repeat(30)],
    ["a private key", "-----BEGIN PRIVATE KEY-----\n" + "MIIEabc123\n".repeat(60) + "-----END PRIVATE KEY-----"],
  ])("never leaves half of %s at a cut", async (_label, secret) => {
    const { buildRawSummary } = await import("./parser.js");
    const { scrub } = await import("./scrubber.js");
    const body = secret.slice(30, 60);
    // Slide the secret across both cuts (after the first 4000 and before the
    // last 4000 characters of the assistant text).
    for (let shift = 0; shift <= secret.length; shift += Math.ceil(secret.length / 12)) {
      for (const text of [
        "x ".repeat(2000).slice(shift) + secret + " y".repeat(20_000),
        "x ".repeat(20_000) + secret + " y".repeat(2000).slice(shift),
      ]) {
        const s = scrub(buildRawSummary({ userText: text, assistantText: text, toolCallCount: 0, filesTouched: [] }));
        expect(s).not.toContain(body.slice(0, 10));
      }
    }
  });

  it("exports extractToolResultContent, rendering non-text parts as [type]", async () => {
    const { extractToolResultContent } = await import("./parser.js");
    expect(extractToolResultContent([{ type: "text", text: "hi" }, { type: "input_image" }])).toBe("hi\n[input_image]");
  });
});

describe("parseSession plain-string user messages", () => {
  const user = (content: string, extra: object = {}) => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });

  it("puts what the user typed into transcriptText, in order", () => {
    const parsed = parseSession(
      writeSession([
        user("Use pnpm here, never npm"),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Switching to pnpm." }] } },
        user("Also pin the lockfile"),
      ]),
      "hash",
    );
    expect(parsed.transcriptText).toBe(
      "Use pnpm here, never npm\n\nSwitching to pnpm.\n\nAlso pin the lockfile",
    );
  });

  it("leaves out text the harness injected, so vir never re-distills its own CLAUDE.md notes", () => {
    const parsed = parseSession(
      writeSession([
        user("a whole skill body", { isMeta: true }),
        user("summary of the earlier conversation", { isCompactSummary: true }),
        user("<system-reminder>\nGotchas (from vir)\n</system-reminder>\nfix the login bug"),
        user("<system-reminder>only a reminder</system-reminder>"),
      ]),
      "hash",
    );
    expect(parsed.transcriptText).toBe("fix the login bug");
  });

  it("reads only conversation lines, not Claude Code's copies of the API request", () => {
    const parsed = parseSession(
      writeSession([
        user("fix the login bug"),
        { type: "api-request-blob", hash: "h", message: { role: "system", content: "You are Claude Code" } },
        { type: "api-request-blob", hash: "h", message: { role: "user", content: [{ type: "text", text: "fix the login bug" }] } },
        { type: "api-request-blob", hash: "h", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } },
      ]),
      "hash",
    );
    expect(parsed.transcriptText).toBe("fix the login bug");
    expect(parsed.userText).toBe("fix the login bug");
    expect(parsed.toolCallCount).toBe(0);
  });

  it("drops injected text from block-array user messages too", () => {
    const parsed = parseSession(
      writeSession([
        {
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "text", text: "<system-reminder>CLAUDE.md</system-reminder>" },
              { type: "text", text: "look at this screenshot" },
            ],
          },
        },
      ]),
      "hash",
    );
    expect(parsed.transcriptText).toBe("look at this screenshot");
  });
});
