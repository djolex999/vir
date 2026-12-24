# Memory Index Trial Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put vir's lessons in Claude Code's `MEMORY.md` for three projects, count which ones agents use, and be able to remove every trace.

**Architecture:** A small experiment under `eval/memoryTrial/`, compiled by `eval:build` like the other evals. Pure functions edit the index text and score transcripts; a thin CLI (`plan`, `apply`, `report`, `remove`) does the file work. The vir database is opened read-only, and nothing ships in the npm package.

**Tech Stack:** TypeScript strict, Node 20, vitest, existing vir modules. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-24-memory-index-trial-design.md`

## Global Constraints

- Run everything with Node 20 first on `PATH` (`export PATH=$(ls -d ~/.nvm/versions/node/v20*/bin | tail -1):$PATH`). This worktree's `better-sqlite3` is built for it.
- All trial data goes in `~/.vir/eval/memory-trial/`. The repo is public: no lesson text, transcript text or real session id in code, tests or commits. Fixtures are invented.
- Open the database only as `new StateDb(undefined, { readonly: true })`.
- `apply` and `remove` touch only the text between the markers and the files in `memory/vir/` listed in the manifest.
- Damaged markers, or an index over **22KB (22,528 bytes)** or **180 lines**, change nothing.
- No model calls anywhere. No `any`. Named exports. No barrel file.
- Until Task 5, never run `apply` or `remove` against the real `~/.claude`; tests use temp folders.
- Projects (slug, transcript folder under `claudeProjectsDir`):
  - `growthq-us`, `-Users-djmarkovic999-growthq-us`
  - `muninn`, `-Users-djmarkovic999-projects-muninn`
  - `pripremi-rs`, `-Users-djmarkovic999-projects-pripremi-rs` (applied only once Step 0 is on its `origin/main`)

## Review Focus

1. **A session that never loaded the lessons** (`--bare` workers, old transcripts) must not count. In December that was 27 `growthq_us` runs, and Step 0 went wrong this way. → Task 3
2. **Claude rewrites `MEMORY.md` mid-trial:** adds lines below the section, drops some of ours, or removes a blank line. `remove` keeps all of its text (at worst a final newline is lost), and `report` names the missing ids. → Tasks 1, 3
3. **An index that doesn't end in a newline** must come back byte for byte, and text Claude added after the section must not get glued to the line above. → Task 1
4. **You edit the plan file by hand** and break a line. `apply` stops and names the line number instead of dropping it silently. → Task 2
5. **A note is rejected or flagged between `plan` and `apply`.** It is left out and listed. → Task 2

## Files

| File | Responsibility |
|---|---|
| `eval/memoryTrial/section.ts` | Pure: render, insert, find and remove the section |
| `eval/memoryTrial/lessons.ts` | Pick the live lessons; read and write the plan file |
| `eval/memoryTrial/score.ts` | Pure: scan one transcript, count sessions and uses, decide |
| `eval/memoryTrial/trial.ts` | File work: `plan`, `apply`, `remove`, `report` |
| `eval/memoryTrial/main.ts` | CLI: arguments, printing, exit code |
| `eval/memoryTrial/*.test.ts` | One test file each for `section`, `lessons`, `score`, `trial` |
| `eval/paths.ts` | Add `MEMORY_TRIAL_DIR` (covered by `noLeak.test.ts`) |
| `src/claude/updater.ts` | Export the existing `lessonOf`; no behavior change |
| `package.json` | Add the `memory-trial` script |

---

### Task 1: Section text

**Files:** Create `eval/memoryTrial/section.ts`, `eval/memoryTrial/section.test.ts`

**Interfaces:**
- Consumes: `VIR_START`, `VIR_END` from `../../src/claude/updater.js`.
- Produces:
  - `interface Lesson { id: string; text: string }` (`id` is 8 hex characters)
  - `HEADING = "## Lessons from past sessions (vir)"`
  - `renderLine(l: Lesson): string`
  - `parseLine(line: string): Lesson | null`
  - `renderSection(lessons: Lesson[]): string`
  - `insertSection(raw: string, lessons: Lesson[]): string` (throws)
  - `removeSection(raw: string): string` (throws)
  - `sectionIds(raw: string): string[]`

Fixed copy, between the two markers:

```
## Lessons from past sessions (vir)
If one applies to your task, open its note before relying on it, and cite it in your reply as `vir:<id>`.
- <text> [<id>](vir/<id>.md)
```

Rules the tests don't make obvious:
- The section is appended as `"\n" + section + "\n"`. `removeSection` cuts exactly that. If the text before it lacks a trailing newline and text follows, keep one newline between them.
- A marker counts only when it is alone on its line. Valid means one START followed by one END. Anything else throws `VIR markers in MEMORY.md are damaged`. No markers at all: `removeSection` returns the input unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
const L: Lesson[] = [
  { id: "aaaa1111", text: "Run the migration before the API: it reads the new column." },
  { id: "bbbb2222", text: "`foo()` must be awaited [see docs](x)." },
];

it.each(["- [A](a.md) — one\n", "- [A](a.md) — one", ""])("insert then remove is byte-identical: %j", (raw) => {
  expect(removeSection(insertSection(raw, L))).toBe(raw);
});
it("keeps text Claude added below the section, on its own line", () => {
  expect(removeSection(insertSection("- one", L) + "- two\n")).toBe("- one\n- two\n");
});
it("loses no text when the blank line before the section is gone", () => {
  const edited = insertSection("- one\n", L).replace("\n\n<!-- VIR:START", "\n<!-- VIR:START");
  expect(removeSection(edited)).toBe("- one"); // same text as inserting into "- one", so the newline can't be recovered
});
it("refuses a second section", () => {
  expect(() => insertSection(insertSection("", L), L)).toThrow("already has a vir section");
});
it.each([`${VIR_START}\n- x\n`, `- x\n${VIR_END}\n`, `${VIR_END}\n${VIR_START}\n`])("refuses damaged markers: %j", (raw) => {
  expect(() => removeSection(raw)).toThrow("damaged");
  expect(() => insertSection(raw, L)).toThrow("damaged");
});
it("refuses an index over 22,528 bytes or 180 lines", () => {
  expect(() => insertSection("x".repeat(22_500), L)).toThrow("22KB");
  expect(() => insertSection("x\n".repeat(178), L)).toThrow("180 lines");
});
it("round-trips a line and reports the ids still present", () => {
  expect(L.map(renderLine).map(parseLine)).toEqual(L);
  expect(parseLine("- text without a link")).toBeNull();
  const raw = insertSection("", L).split("\n").filter((l) => !l.includes("aaaa1111")).join("\n");
  expect(sectionIds(raw)).toEqual(["bbbb2222"]);
});
```

- [ ] **Step 2: Run** `npx vitest run eval/memoryTrial/section.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `section.ts`** with the signatures above. Limits apply to the whole resulting file: bytes with `Buffer.byteLength`, lines as non-final `\n`-separated lines.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `test(eval): memory trial section text, reversible insert and remove`. Include the spec and this plan.

---

### Task 2: Lessons and the plan file

**Files:** Create `eval/memoryTrial/lessons.ts`, `eval/memoryTrial/lessons.test.ts`; modify `src/claude/updater.ts` (`function lessonOf` → `export function lessonOf`)

**Interfaces:**
- Consumes: `Lesson`, `renderLine`, `parseLine` (Task 1); `DistilledRow`, `AuditRow`, `GroundRow` from `src/state/db.js`; `flaggedNotePaths`, `lessonOf` from `src/claude/updater.js`; `kebab`, `noteRef`, `sessionSuffix` from `src/pipeline/slug.js`.
- Produces:
  - `interface PickedLesson extends Lesson { notePath: string }` (absolute vault path)
  - `pickLessons(o: { rows: DistilledRow[]; audits: AuditRow[]; grounds: GroundRow[]; slug: string; root: string; isVerified: (r: DistilledRow) => boolean; exists: (p: string) => boolean }): PickedLesson[]`
  - `renderPlanFile(slug: string, lessons: Lesson[]): string`
  - `readPlanFile(text: string): Lesson[]` (throws)

Rules:
- A row belongs to a project when `kebab(row.project) === slug`.
- Flagged rows are left out unless `isVerified`. Rows whose note file doesn't exist are left out. A repeated id keeps the first.
- Order: gotcha, decision, pattern, tool; newest `startedAt` first within each. The note path is `join(root, noteRef(row) + ".md")`.
- The plan file starts with `# ` and `> ` lines that say "Delete any line you don't want, then run apply." Then come the lesson lines. `readPlanFile` ignores blank lines and lines starting with `#` or `>`; any other line that `parseLine` rejects throws `line <n>: not a lesson line`.

- [ ] **Step 1: Write the failing tests.** Build invented rows with a local `row(overrides)` helper; use session ids such as `aaaa1111-0000-4000-8000-000000000000`.

```ts
it("matches the project by slug, across spellings", …)      // "growthq_us" and "growthq-us" both match "growthq-us"; "growthq" does not
it("leaves out a flagged note, and keeps it when verified", …) // fresh audit verdict "reject"
it("leaves out a note whose file is missing", …)
it("orders gotchas first, newest first within a category", …)
it("uses the stored lesson, else the one extracted from the note", …)
it("reads back what it wrote, minus deleted lines", () => {
  const text = renderPlanFile("muninn", L).split("\n").filter((l) => !l.includes("aaaa1111")).join("\n");
  expect(readPlanFile(text).map((l) => l.id)).toEqual(["bbbb2222"]);
});
it("names the line it can't read", () => {
  expect(() => readPlanFile("# t\n- broken line\n")).toThrow("line 2");
});
```

Each named test asserts the returned `id` list (or `text`, for the lesson test) with `toEqual`.

- [ ] **Step 2: Run** `npx vitest run eval/memoryTrial/lessons.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `lessons.ts`** and export `lessonOf`.
- [ ] **Step 4: Run** `npx vitest run eval/memoryTrial src/claude`. Expected: PASS, with the existing updater tests unchanged.
- [ ] **Step 5: Commit** `test(eval): memory trial lesson picking and plan file`.

---

### Task 3: Counting and the decision

**Files:** Create `eval/memoryTrial/score.ts`, `eval/memoryTrial/score.test.ts`

**Interfaces:**
- Consumes: `HEADING` (Task 1).
- Produces:

```ts
interface Use { id: string; kind: "cite" | "open"; at: string; quote: string }   // quote: up to 300 chars around it
interface SessionScan {
  sessionId: string; project: string; startedAt: string | null; entrypoint: string | null;
  sidechain: boolean; typed: number; loaded: boolean; firstPrompt: string; uses: Use[];
}
interface Window { appliedAt: string; removedAt: string | null; ids: string[] }
type Verdict = "helpful" | "none" | "misleading";
interface Verdicts { exclude: string[]; uses: Record<string, Verdict> }           // key: "<sessionId>:<id>"
type Decision = "running" | "judge" | "keep" | "remove" | "pause" | "no-verdict";

class SessionScanner { constructor(sessionId: string, project: string); line(raw: string): void; result(): SessionScan }
countable(scans: SessionScan[], windows: Record<string, Window>, exclude: string[]): SessionScan[]
decide(sessions: SessionScan[], verdicts: Verdicts, now: Date): Decision
```

Transcript facts, checked on real files on 2026-12-24:
- Loaded instructions are lines with `type: "attachment"` and `attachment.type === "instructions"`. `attachment.files[]` has `{ path, type, content }`, and the memory index has `type: "AutoMem"`. **Loaded** means an `AutoMem` file whose content includes `HEADING`.
- Skip `api-request-blob` lines: they repeat the whole prompt, citations included.
- **Typed** is a `type: "user"` line with `origin.kind === "human"`, without `isMeta`, whose content is a string or has a `text` block. Prompts sent by agents have no human `origin`, even when `entrypoint` is `claude-desktop`. (Added after the review: 16 of 73 December sessions were agent-started.)
- `entrypoint` is `claude-desktop`, `cli` or `sdk-cli`. Anything starting with `sdk` is excluded.

Rules:
- **Cite:** `/\bvir:([0-9a-f]{8})\b/g` in assistant `text` blocks only.
- **Open:** a `Read`, `Grep` or `Bash` tool call whose JSON input matches `/(?:^|[/\s"'])vir\/([0-9a-f]{8})\.md/g`. `Write` and `Edit` are upkeep and don't count.
- `countable` keeps sessions that are loaded, typed, not sidechain, not SDK, not excluded, and started at or after `appliedAt` and before `removedAt`. It merges scans with the same `sessionId`, drops uses whose id isn't in the window, keeps one use per id and session, sorts by start, and returns the first 60.
- `decide`, in this order: any `misleading` → `pause`. Under 60 sessions and before `2027-01-22T00:00+01:00` → `running`. Under 30 → `no-verdict`. Used in under 10% of sessions → `remove`. Any use without a verdict → `judge`. At least two thirds `helpful` → `keep`, otherwise `remove`.

- [ ] **Step 1: Write the failing tests.** Build JSONL lines with small helpers (`loadedLine()`, `userLine(text)`, `assistantLine(text)`, `toolLine(name, input)`).

```ts
it("counts a citation in a reply and an opened note", …)          // uses → [["aaaa1111","cite"],["bbbb2222","open"]]
it("ignores a citation in user text, tool results and api-request-blob lines", …) // uses → []
it("ignores Write and Edit on a note copy", …)
it("doesn't count a vault path as an opened copy", …)              // "/Users/x/Vir/vir/gotchas/a-aaaa1111.md" → []
it("is not loaded when the index lacks the heading, or there is no AutoMem file", …)
it("survives a line that isn't JSON", …)
it("countable drops not-loaded, untyped, sidechain, sdk-cli, excluded and out-of-window sessions", …)
it("countable merges one session stored under two folders", …)     // 1 session, uses united
it("countable stops at 60 sessions, earliest first", …)
```

`decide` as a table (`sessions / used / helpful / unjudged / misleading / date → result`):

| Sessions | Used in | Helpful | Unjudged | Misleading | Date | Result |
|---|---|---|---|---|---|---|
| 10 | 1 | 0 | 0 | 1 | 2027-01-05 | `pause` |
| 59 | 9 | 9 | 0 | 0 | 2027-01-21 | `running` |
| 60 | 6 | 4 | 0 | 0 | 2027-01-10 | `keep` |
| 60 | 6 | 3 | 0 | 0 | 2027-01-10 | `remove` |
| 60 | 5 | 5 | 0 | 0 | 2027-01-10 | `remove` |
| 60 | 6 | 4 | 2 | 0 | 2027-01-10 | `judge` |
| 40 | 4 | 3 | 0 | 0 | 2027-01-22 | `keep` |
| 29 | 9 | 9 | 0 | 0 | 2027-01-22 | `no-verdict` |

- [ ] **Step 2: Run** `npx vitest run eval/memoryTrial/score.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `score.ts`.** Pure: no file access.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `test(eval): memory trial counts sessions that loaded the lessons`.

---

### Task 4: Commands

**Files:** Create `eval/memoryTrial/trial.ts`, `eval/memoryTrial/trial.test.ts`, `eval/memoryTrial/main.ts`; modify `eval/paths.ts`, `package.json`

**Interfaces:**
- Consumes: everything above; `loadConfig`, `vaultRoot`, `noteIsVerified`, `StateDb`.
- Produces:
  - `MEMORY_TRIAL_DIR = join(EVAL_DIR, "memory-trial")` in `eval/paths.ts`
  - `TRIAL_PROJECTS: Record<string, string>` (slug → transcript folder, from Global Constraints)
  - `interface TrialEnv { dataDir: string; claudeProjectsDir: string; lessons: (slug: string) => PickedLesson[]; now: () => Date }`
  - `planProject(env, slug, refresh: boolean): string` (returns the plan file path)
  - `applyProject(env, slug): { written: string[]; dropped: string[] }` (ids)
  - `removeProject(env, slug): void`
  - `report(env): Promise<string>` (Markdown, also written to `report.md`)
- Files in `dataDir`: `plan-<slug>.md`, `trial.json` (`Record<slug, Window>`), `backup/<slug>-<timestamp>.md`, `verdicts.json` (yours, optional), `report.md`.

Rules:
- `plan` refuses to overwrite an existing plan file without `--refresh`, so your deletions are safe.
- `apply` order: read the plan file; drop ids no longer in `env.lessons(slug)`; build the new index in memory, so every refusal happens before any write; back up; copy notes to `memory/vir/<id>.md`; write `trial.json`; write `MEMORY.md` through a temp file and rename. It refuses if `MEMORY.md` is missing, a section exists, or `memory/vir/` already exists.
- `remove`: take the section out, delete only the manifest's ids from `memory/vir/`, delete that folder if it is now empty, set `removedAt`. The manifest entry stays, so `report` still works.
- `report` streams top-level `*.jsonl` (not subfolders) from every folder named `<folder>` or starting with `<folder>-`, skipping files last changed before `appliedAt`. It prints: the decision; sessions and uses per project; every use with its key, quote and verdict; ids missing from each live index; 20 evenly spaced sessions without a use, with id and first prompt.
- `main.ts` takes `plan|apply|remove <slug>` and `report`. An unknown command or slug prints usage and exits 1. Errors print one line and exit 1.
- `package.json`: `"memory-trial": "npm run eval:build --silent && node eval/dist/eval/memoryTrial/main.js"`

- [ ] **Step 1: Write the failing tests** against a temp `claudeProjectsDir` and `dataDir`.

```ts
it("plan, apply, remove leaves MEMORY.md byte-identical and no vir folder", …)
it("apply writes only the lines left in the plan file, and copies exactly those notes", …)
it("apply leaves out a lesson that is no longer live and returns it as dropped", …)
it("apply changes nothing when the index would be too big", …)   // MEMORY.md, memory/vir and trial.json all untouched
it("a second apply is refused and changes nothing", …)
it("remove keeps a file it didn't create in memory/vir", …)
it("remove changes nothing when the markers are damaged", …)     // note copies still there too
it("plan won't overwrite an edited plan file without refresh", …)
it("report counts a worktree session and lists a lesson missing from the index", …)
it("report still counts sessions from before remove", …)
```

- [ ] **Step 2: Run** `npx vitest run eval/memoryTrial/trial.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `trial.ts`, `main.ts`, the path constant and the npm script.
- [ ] **Step 4: Run in parallel** `npm run typecheck:all`, `npm run build`, `npx vitest run eval/memoryTrial eval/noLeak.test.ts`. Expected: all pass.
- [ ] **Step 5: Run** `npm test`. Expected: the full suite passes.
- [ ] **Step 6: Check nothing ships:** `npm pack --dry-run 2>&1 | grep -c memoryTrial` prints `0`.
- [ ] **Step 7: Commit** `feat(eval): memory trial plan, apply, report and remove`.

---

### Task 5: Run the trial (with Djole)

No code. **Steps 2 and 4 change real files and need his go-ahead.**

- [ ] **Step 1:** `npm run memory-trial -- plan growthq-us` and `plan muninn`. Expected: about 68 and 27 lines. Give him both file paths, and point out lines that read badly.
- [ ] **Step 2:** After he has trimmed them, `apply growthq-us` and `apply muninn`. Look at both `MEMORY.md` files.
- [ ] **Step 3: Prove it loads.** In each project, run `claude -p --model haiku "Reply with the heading of the vir section in your memory index, nothing else."` Then check that the new transcript has an `AutoMem` file containing `HEADING`. It has no human `origin`, so it never counts. If the heading isn't there, `remove` and stop.
- [ ] **Step 4:** Once `git -C ~/projects/pripremi.rs show origin/main:CLAUDE.md | wc -c` prints about 1,900 instead of 137,449, do Steps 1–3 for `pripremi-rs`. If that hasn't happened by 2027-01-10, run the trial with two projects.
- [ ] **Step 5:** Run `report` about once a week. Read each use in its transcript, propose verdicts with quotes, and let him confirm them before they go in `verdicts.json`. On `pause`, `remove` that project the same day.
- [ ] **Step 6:** When the decision is `keep`, `remove` or `no-verdict`, write the result into the spec, like the memory hook design did. On `remove`, run `remove` for every project and delete `eval/memoryTrial/` in the same change.
