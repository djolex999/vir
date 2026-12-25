# vir report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `vir report [path]` writes a local page of the errors, instruction size and outdated instructions in one project.

**Architecture:** `src/report/errors.ts` turns transcripts into recurring errors. `src/report/instructions.ts` measures what loads at session start. `gather.ts` joins them with drift and accepted rules, `render.ts` draws the page with the helpers `vir ui` already has, and `src/cli/report.ts` writes the files.

**Tech Stack:** TypeScript strict, Node 20+, vitest. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-25-vir-report-design.md`

## Global Constraints

- No model call and no network. No new dependency.
- At most 10 errors, each in at least 3 sessions.
- Files go to `~/.vir/reports/<slug>-<id>/<YYYY-MM-DD>.html` and `.json`, written with `writePrivateFile`.
- Every value from a transcript or repo goes through `scrub` and then the HTML escaper.
- `vir ui` output doesn't change.

## Review Focus

1. A resumed session repeats old lines: the same `tool_use_id` counts once. (Task 1)
2. `my-app` and `my-app-api` share an encoded folder prefix: the second one's sessions must not count for the first. (Task 1)
3. A transcript with a broken last line, or one that can't be read: skipped, the rest still counts. (Task 1)
4. An error text holding a key or HTML: neither reaches the page. (Tasks 1 and 3)
5. A project with no sessions, no git or no `CLAUDE.md`: a readable page or a clear message, not a crash. (Tasks 2 and 3)

---

### Task 1: Recurring errors

**Files:** Create `src/report/errors.ts`, `src/report/errors.test.ts`

**Interfaces, produces:**
- `errorLine(text: string, shell?: boolean): string | null`: the line that says what went wrong, or null when nothing does
- `interface RecurringError { key: string; tool: string; example: string; sessions: number; times: number; lastSeen: string | null }`
- `interface ErrorScan { sessions: number; toolCalls: number; errors: number; from: string | null; to: string | null; recurring: RecurringError[] }`
- `scanErrors(root: string, projectsDir: string): Promise<ErrorScan>`

> Tasks 1 and 3 changed after review: see "Changed while building" in the spec.

- [x] Tests for `errorLine`: skips `Exit code 1` and picks `ls: x: No such file or directory`; takes the last line of a Python traceback; returns null for plain output such as `# HANDOFF.md`; returns null for a refused call.
- [x] Tests for `scanErrors` on temp transcripts: 3 sessions recur and 2 don't; paths and numbers group together; approval stops form one group; a repeated `tool_use_id` counts once; a neighbour folder, a sidechain line and an SDK run don't count; a broken line is skipped; a key in an error is redacted.
- [x] Implement, streaming each file line by line. Run `npx vitest run src/report/errors.test.ts`. Expected: pass.

### Task 2: Instruction size

**Files:** Create `src/report/instructions.ts`, `src/report/instructions.test.ts`

**Interfaces, produces:**
- `interface InstructionFile { label: string; bytes: number; tokens: number }`
- `measureInstructions(root: string, home: string): InstructionFile[]`, largest first. Tokens are characters / 4, rounded.

Counts, following Claude Code's docs: `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` in the project and the folders above it, the user's own `CLAUDE.md`, rules without a `paths:` field (project and user), their `@imports` (four levels), `AGENTS.md` when there is no `CLAUDE.md`, and the part of `MEMORY.md` that loads (200 lines or 25 KB).

- [x] Tests: each file kind; an import loop ends; an import inside a code block is ignored; a rule with `paths:` is left out; `MEMORY.md` is capped; nothing found gives `[]`.
- [x] Implement. Run `npx vitest run src/report/instructions.test.ts`. Expected: pass.

### Task 3: Page, command and docs

**Files:** Create `src/report/gather.ts`, `src/report/render.ts`, `src/report/render.test.ts`, `src/cli/report.ts`, `src/cli/report.test.ts`. Modify `src/dashboard/render.ts` (exports only), `src/cli.ts`, `README.md`, `CHANGELOG.md`, `site/src/content/docs/docs/commands.md`

**Interfaces, consumes:** Tasks 1 and 2, `runDrift`, `StateDb.listInsights`, `openFile`.
**Produces:** `gatherReport(path: string, deps?: Partial<ReportDeps>): Promise<ReportData>`, `renderReport(d: ReportData): string`, `reportCommand(path: string | undefined, opts: { open: boolean }): Promise<void>`

- [x] Render tests: escapes HTML in an error; shows sessions out of the total; says so when nothing recurs; leaves lessons out when there are none; no `<script` and the same content policy as `vir ui`.
- [x] Command test in a temp home: writes both files without a config or database; a folder with no sessions exits 1 with a message.
- [x] Implement, wire up, document. Run the full suite, `npm run typecheck:all` and `npm run build`. Expected: all pass.
- [x] Run it on the three real projects and read every error shown. Expected: the spec's "done when".
