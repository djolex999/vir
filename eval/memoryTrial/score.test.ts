import { describe, expect, it } from "vitest";
import {
  countable,
  decide,
  type Decision,
  type SessionScan,
  SessionScanner,
  type Use,
  type Verdict,
  type Verdicts,
  type Window,
} from "./score.js";
import { HEADING } from "./section.js";

// Invented transcript lines in the shape Claude Code writes them.
const line = (o: object): string =>
  JSON.stringify({ timestamp: "2026-12-28T10:00:00.000Z", entrypoint: "claude-desktop", isSidechain: false, ...o });
const loadedLine = (content = `- a memory\n\n${HEADING}\n- x`, type = "AutoMem"): string =>
  line({
    type: "attachment",
    attachment: { type: "instructions", files: [{ path: "/x/memory/MEMORY.md", type, content }] },
  });
const HUMAN = { origin: { kind: "human" } };
const userLine = (text: string): string => line({ type: "user", ...HUMAN, message: { role: "user", content: text } });
const toolResult = (text: string): string =>
  line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: text }] } });
const assistantLine = (text: string): string =>
  line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const toolLine = (name: string, input: object): string =>
  line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name, input }] } });

function scan(...lines: string[]): SessionScan {
  const s = new SessionScanner("s1", "muninn");
  for (const l of lines) s.line(l);
  return s.result();
}
const found = (s: SessionScan): string[][] => s.uses.map((u) => [u.id, u.kind]);

describe("SessionScanner", () => {
  it("reads the load time, entrypoint, typed messages and the first prompt", () => {
    const s = scan(loadedLine(), userLine("fix the\nbug"), toolResult("out"), userLine("thanks"));
    expect(s).toMatchObject({
      sessionId: "s1",
      project: "muninn",
      loadedAt: "2026-12-28T10:00:00.000Z",
      entrypoint: "claude-desktop",
      sidechain: false,
      typed: 2,
      firstPrompt: "fix the bug",
    });
  });

  it("counts a long-running session from the prompt that first had the lessons", () => {
    const old = { timestamp: "2026-12-11T10:00:00.000Z" };
    const s = scan(
      line({ ...old, type: "user", ...HUMAN, message: { role: "user", content: "weeks ago" } }),
      loadedLine("- a memory"),
      assistantLine("done"),
      userLine("today's prompt"), // the prompt is stored just before the index loads
      loadedLine(),
      assistantLine("ok"),
      userLine("and another"),
    );
    expect(s).toMatchObject({ loadedAt: "2026-12-28T10:00:00.000Z", typed: 2, firstPrompt: "today's prompt" });
  });

  it("doesn't count a prompt Claude had already started answering when the lessons loaded", () => {
    const lines = [userLine("before"), assistantLine("working"), loadedLine(), assistantLine("still working")];
    expect(scan(...lines)).toMatchObject({ typed: 0, firstPrompt: "" });
    expect(scan(...lines, userLine("after"))).toMatchObject({ typed: 1, firstPrompt: "after" });
  });

  it("doesn't count a prompt an agent sent, even from the desktop app", () => {
    const sent = line({ type: "user", message: { role: "user", content: "You score one issue." } });
    const notice = line({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "done" } });
    expect(scan(loadedLine(), sent, notice)).toMatchObject({ entrypoint: "claude-desktop", typed: 0, firstPrompt: "" });
  });

  it("shows the prompt, not the app's reminder before it", () => {
    const reminder = "<system-reminder>\nYou are operating in a git worktree.\n</system-reminder>";
    const blocks = [{ type: "text", text: reminder }, { type: "text", text: "fix the login bug" }];
    expect(scan(loadedLine(), line({ type: "user", ...HUMAN, message: { role: "user", content: blocks } })).firstPrompt).toBe("fix the login bug");
    expect(scan(loadedLine(), userLine(`${reminder}\nfix the login bug`)).firstPrompt).toBe("fix the login bug");
  });

  it("doesn't count injected (isMeta) user lines as typed", () => {
    expect(scan(loadedLine(), line({ type: "user", ...HUMAN, isMeta: true, message: { role: "user", content: "x" } })).typed).toBe(0);
  });

  it("counts a citation in a reply and an opened note", () => {
    const s = scan(
      assistantLine("Migrating first (vir:aaaa1111)."),
      toolLine("Read", { file_path: "/Users/x/.claude/projects/-p/memory/vir/bbbb2222.md" }),
    );
    expect(found(s)).toEqual([["aaaa1111", "cite"], ["bbbb2222", "open"]]);
    expect(s.uses[0]?.quote).toContain("Migrating first");
  });

  it("counts a note opened from a shell command", () => {
    expect(found(scan(toolLine("Bash", { command: "cd memory && cat vir/aaaa1111.md" })))).toEqual([["aaaa1111", "open"]]);
  });

  it("counts a note opened by its bare name inside the notes folder", () => {
    expect(found(scan(toolLine("Bash", { command: "cd /x/memory/vir && cat aaaa1111.md" })))).toEqual([["aaaa1111", "open"]]);
    expect(found(scan(toolLine("Grep", { path: "/x/memory/vir", glob: "bbbb2222.md" })))).toEqual([["bbbb2222", "open"]]);
    expect(found(scan(toolLine("Bash", { command: "cat aaaa1111.md" })))).toEqual([]);
  });

  it("ignores a citation in user text, tool results and api-request-blob lines", () => {
    const blob = line({ type: "api-request-blob", message: { role: "assistant", content: [{ type: "text", text: "vir:aaaa1111" }] } });
    expect(found(scan(userLine("see vir:aaaa1111"), toolResult("vir:aaaa1111"), blob))).toEqual([]);
  });

  it("ignores Write and Edit on a note copy", () => {
    const input = { file_path: "/x/memory/vir/aaaa1111.md" };
    expect(found(scan(toolLine("Write", input), toolLine("Edit", input)))).toEqual([]);
  });

  it("doesn't count a vault path as an opened copy", () => {
    expect(found(scan(toolLine("Read", { file_path: "/Users/x/Vir/vir/gotchas/a-aaaa1111.md" })))).toEqual([]);
  });

  it("is not loaded when the index lacks the heading, or there is no AutoMem file", () => {
    expect(scan(loadedLine("- a memory")).loadedAt).toBeNull();
    expect(scan(loadedLine(HEADING, "Project")).loadedAt).toBeNull();
    expect(scan(userLine(HEADING)).loadedAt).toBeNull();
  });

  it("survives lines that aren't JSON objects", () => {
    expect(scan("{broken", "null", "[]", "", loadedLine(), userLine("hi")).typed).toBe(1);
  });
});

const use = (id: string): Use => ({ id, kind: "cite", at: "", quote: "" });
function session(sessionId: string, over: Partial<SessionScan> = {}): SessionScan {
  return {
    sessionId,
    project: "muninn",
    loadedAt: "2026-12-28T10:00:00.000Z",
    entrypoint: "claude-desktop",
    sidechain: false,
    typed: 1,
    firstPrompt: "",
    uses: [],
    ...over,
  };
}
const WINDOWS: Record<string, Window> = {
  muninn: { appliedAt: "2026-12-27T00:00:00.000Z", removedAt: "2027-01-05T00:00:00.000Z", ids: ["aaaa1111", "bbbb2222"] },
};

describe("countable", () => {
  it("drops not-loaded, untyped, sidechain, SDK, excluded and out-of-window sessions", () => {
    const scans = [
      session("ok"),
      session("not-loaded", { loadedAt: null }),
      session("untyped", { typed: 0 }),
      session("sidechain", { sidechain: true }),
      session("sdk", { entrypoint: "sdk-cli" }),
      session("excluded"),
      session("before", { loadedAt: "2026-12-26T23:59:59.000Z" }),
      session("after", { loadedAt: "2027-01-05T00:00:00.000Z" }),
      session("other-project", { project: "elsewhere" }),
    ];
    expect(countable(scans, WINDOWS, ["excluded"]).map((s) => s.sessionId)).toEqual(["ok"]);
  });

  it("merges one session stored under two folders", () => {
    const [merged, ...rest] = countable(
      [session("s", { uses: [use("aaaa1111")] }), session("s", { uses: [use("aaaa1111"), use("bbbb2222")] })],
      WINDOWS,
      [],
    );
    expect(rest).toEqual([]);
    expect(merged?.uses.map((u) => u.id)).toEqual(["aaaa1111", "bbbb2222"]);
  });

  it("keeps one use per lesson and drops ids that aren't in the trial", () => {
    const s = session("s", { uses: [use("aaaa1111"), use("aaaa1111"), use("cccc3333")] });
    expect(countable([s], WINDOWS, [])[0]?.uses.map((u) => u.id)).toEqual(["aaaa1111"]);
  });

  it("stops at 60 sessions, earliest first", () => {
    const scans = Array.from({ length: 65 }, (_, i) =>
      session(`s${i}`, { loadedAt: new Date(Date.UTC(2026, 11, 28, 0, 65 - i)).toISOString() }),
    );
    const out = countable(scans, WINDOWS, []);
    expect(out).toHaveLength(60);
    expect(out[0]?.sessionId).toBe("s64");
    expect(out[59]?.sessionId).toBe("s5");
  });
});

describe("decide", () => {
  // `used` sessions with one use each; the rest of the verdicts are "none".
  function setup(n: number, used: number, helpful: number, unjudged: number, misleading: number): [SessionScan[], Verdicts] {
    const uses: Record<string, Verdict> = {};
    const sessions = Array.from({ length: n }, (_, i) => session(`s${i}`, { uses: i < used ? [use("aaaa1111")] : [] }));
    for (let i = 0; i < used - unjudged; i += 1) {
      uses[`s${i}:aaaa1111`] = i < helpful ? "helpful" : i < helpful + misleading ? "misleading" : "none";
    }
    return [sessions, { exclude: [], uses }];
  }

  it.each<[number, number, number, number, number, string, Decision]>([
    [10, 1, 0, 0, 1, "2027-01-05", "pause"],
    [59, 9, 9, 0, 0, "2027-01-21", "running"],
    [60, 6, 4, 0, 0, "2027-01-10", "keep"],
    [60, 6, 3, 0, 0, "2027-01-10", "remove"],
    [60, 5, 5, 0, 0, "2027-01-10", "remove"],
    [60, 6, 4, 2, 0, "2027-01-10", "judge"],
    [40, 4, 3, 0, 0, "2027-01-22", "keep"],
    [29, 9, 9, 0, 0, "2027-01-22", "no-verdict"],
  ])("%i sessions, %i used, %i helpful, %i unjudged, %i misleading on %s → %s", (n, used, helpful, unjudged, misleading, date, want) => {
    const [sessions, verdicts] = setup(n, used, helpful, unjudged, misleading);
    expect(decide(sessions, verdicts, new Date(date))).toBe(want);
  });

  it("stops saying pause once the misled project's lessons are removed", () => {
    const [sessions, verdicts] = setup(10, 1, 0, 0, 1);
    expect(decide(sessions, verdicts, new Date("2027-01-05"), new Set(["muninn"]))).toBe("running");
  });
});
