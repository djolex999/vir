import { describe, expect, it } from "vitest";
import type { RecurringError } from "./errors.js";
import type { ReportData } from "./gather.js";
import { renderReport } from "./render.js";

const error = (over: Partial<RecurringError> = {}): RecurringError => ({
  key: "Bash: x",
  tool: "Bash",
  example: "jq: command not found",
  sessions: 4,
  times: 9,
  lastSeen: "2026-12-10T10:00:00.000Z",
  ...over,
});
const data = (recurring: RecurringError[] = [], over: Partial<ReportData> = {}): ReportData => ({
  generatedAt: "2026-12-25T10:00:00.000Z",
  version: "0.46.0",
  project: "my-app",
  branch: "main",
  behind: 0,
  scan: { sessions: 12, toolCalls: 3400, errors: 80, from: "2026-11-20T10:00:00.000Z", to: "2026-12-24T10:00:00.000Z", recurring, recurringTotal: recurring.length },
  instructions: [],
  outdated: [],
  lessons: [],
  ...over,
});
const h1 = (html: string): string | undefined => /<h1>(.*?)<\/h1>/.exec(html)?.[1];

describe("renderReport", () => {
  it("leads with how many errors keep coming back, out of all sessions", () => {
    const html = renderReport(data([error()]));
    expect(h1(html)).toBe("1 error keeps coming back in my-app");
    expect(html).toContain("4 of 12");
    expect(html).toContain("jq: command not found");
    expect(html).toContain("3,400 tool calls and 80 that failed");
    expect(h1(renderReport(data([error(), error({ key: "b" })])))).toBe("2 errors keep coming back in my-app");
  });

  it("says so when nothing recurs", () => {
    const html = renderReport(data());
    expect(h1(html)).toBe("No recurring errors in my-app");
    expect(html).toContain("No error came back in 3 or more sessions.");
  });

  it("counts every recurring error in the headline, not only the ones shown", () => {
    const d = data([error()]);
    expect(h1(renderReport({ ...d, scan: { ...d.scan, recurringTotal: 14 } }))).toBe("14 errors keep coming back in my-app");
  });

  it("warns when the checkout is behind the main branch", () => {
    expect(renderReport(data([], { behind: 633, branch: "old" }))).toContain("Branch old is 633 commits behind");
    expect(renderReport(data([], { behind: null }))).not.toContain("This checkout is old");
    expect(renderReport(data())).not.toContain("This checkout is old");
  });

  it("explains approval stops instead of quoting one as if it were the problem", () => {
    expect(renderReport(data([error({ key: "approval", example: "This command requires approval" })]))).toContain("Commands Claude Code didn’t run by itself");
  });

  it("shows text from sessions and docs as text, never as markup", () => {
    const bad = '<img src=x onerror="alert(1)">';
    const html = renderReport(
      data([error({ example: bad, tool: bad })], {
        project: bad,
        instructions: [{ label: bad, bytes: 1, tokens: 1 }],
        outdated: [{ doc: bad, line: 1, text: bad, detail: bad, now: bad }],
        lessons: [{ rule: bad, sessions: 3 }],
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'");
  });

  it("redacts keys in outdated instructions and lessons", () => {
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";
    const html = renderReport(data([], { outdated: [{ doc: "CLAUDE.md", line: 2, text: key, detail: "gone", now: null }], lessons: [{ rule: `use ${key}`, sessions: 3 }] }));
    expect(html).not.toContain("abcdefghijkl");
  });

  it("adds up what loads at the start, and leaves lessons out when there are none", () => {
    const html = renderReport(data([], { instructions: [{ label: "CLAUDE.md", bytes: 95_334, tokens: 23_800 }, { label: "MEMORY.md", bytes: 400, tokens: 100 }] }));
    expect(html).toContain("About 23,900 tokens");
    expect(html).toContain("93 KB");
    expect(html).not.toContain("Lessons learned");
  });
});
