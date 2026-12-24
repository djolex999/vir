# Memory index trial design

Status: **approved 2026-12-24**, with `pripremi.rs` joining once Step 0 is live there. **Running since 2026-12-24** in `growthq_us` (46 lessons) and `muninn` (20) after the owner trimmed the lists; the numbers below are from before that. Plan: `docs/superpowers/plans/2026-12-24-memory-index-trial.md`. Code checked at `e7fd7ea` (v0.45.1), data on 2026-12-24.

**The ask:** put vir's lessons in Claude Code's own memory index for three projects, and find out whether agents use them.

**The answer:** a throwaway script adds a marked section to each project's `MEMORY.md`, one line per lesson, each linking to a copy of its note. We count what gets used over 60 sessions, then keep the idea or remove every trace.

## Why

Agents don't ask vir for notes. In these three projects they called vir in **0 of 57** December sessions and opened no vault notes. Claude Code loads the first 200 lines or 25KB of `MEMORY.md` at the start of every session, and all worktrees of a repo share one copy. The lessons would already be in front of the agent.

### Two corrections to what I told you in chat

(Earlier versions of this doc said 99 and then 72 sessions. Those included `dsworker` runs that load no memory, and sessions other agents started from the desktop app. 57 had a message Djole typed.)

- **Agents open their own memory files less than I said.** I reported 32 of 162 sessions, but that included upkeep. In these three projects, 18 of the 72 sessions that loaded memory (agent-started ones included) touched a memory file, 12 of those without also editing one, and only 5 did it within their first five tool calls. Opening notes is therefore a weak signal, and this design also counts lessons used straight from the index.
- **Agents weren't only ignoring the instruction.** None of the three `CLAUDE.md` files has vir's project block. `pripremi.rs` has it only in `AGENTS.md`, `muninn` nowhere, and for `growthq_us` vir wrote it to `~/projects/growthq_us`, a checkout last committed to on September 10. You work in `~/growthq_us`. The one-line pointer in your global `CLAUDE.md` did load.

## Goals and limits

- **Goal:** learn whether lessons that are already loaded change what agents do.
- **Not in this trial:** a `vir` command, a release, automatic updates, Codex, other projects, or fixing where `sync-claude` writes.
- **It fails even if it works technically when** a wrong lesson misleads an agent, or Claude's own memories get lost or crowded out.

## Approaches

1. **Every lesson in `MEMORY.md` (chosen).** Loads in each session and worktree, stays on your Mac, needs no hook. It costs tokens in every session, and Claude can edit the file.
2. **One line in `MEMORY.md` pointing to a list of lessons.** Almost free, but the agent has to decide to open it, which is the step that fails today.
3. **A SessionStart hook that prints the lessons.** Claude can't edit them, and nothing touches its memory. But it changes your global settings and needs an installer. This is the best fallback if Claude keeps rewriting the section.
4. **A longer block in `CLAUDE.md`.** Uncommitted, it doesn't reach worktrees. Committed, it would publish private lessons: `muninn` is a public repo.

## Design

**Script.** `eval/memoryTrial/`, run by hand from the repo as `npm run memory-trial -- <command>`. Like the other experiments in `eval/`, it is typed, tested and never in the npm package. Its files stay in `~/.vir/eval/memory-trial/`, because this repo is public. It opens the vir database read-only and has four commands:

| Command | What it does |
|---|---|
| `plan` | Writes the proposed lines to one file per project. You delete any you don't want. |
| `apply` | Backs up `MEMORY.md`, copies the notes, adds the section. |
| `report` | Counts sessions and uses from the transcripts. |
| `remove` | Deletes the section and the copied notes, leaves everything else. |

**What the agent sees** (made-up lesson), below Claude's own lines:

```
<!-- VIR:START -->
## Lessons from past sessions (vir)
If one applies to your task, open its note before relying on it, and cite it in your reply as `vir:<id>`.
- Run the migration before deploying the API: it reads the new column on boot. [1a2b3c4d](vir/1a2b3c4d.md)
<!-- VIR:END -->
```

**Which lessons.** Every live note in the project, except those an audit or transcript check flagged, unless you verified them. This is the rule `sync-claude` uses (`flaggedNotePaths`). A note with a stored lesson uses it; otherwise the line comes from `extractLesson`.

| Project | Lines | Total index size | Added per session |
|---|---|---|---|
| `growthq_us` | 68 | about 17KB | about 3,700 tokens |
| `pripremi.rs` | 87 | about 20KB | about 4,800 tokens |
| `muninn` | 27 | about 6KB | about 1,400 tokens |

Sizes are estimates at 3.6 bytes per token. This is more than the 3,000 tokens I quoted for the two larger projects. `apply` refuses to write an index over 22KB or 180 lines.

**Weak lines.** Almost every gotcha has a written lesson. About 100 decisions, patterns and tool notes don't, and some of their extracted lines read badly. That's why `plan` lets you delete lines first.

**Note copies.** Each note is copied to `memory/vir/<id>.md`. Full vault paths would push `pripremi.rs` to the 25KB limit, and reading outside the project folder can trigger a permission prompt. The vault stays the original.

**Frozen for the trial.** The list doesn't update, so every session sees the same thing and nothing rewrites the file while Claude may be editing it. `report` says if any lines went missing. `autoDreamEnabled` is on in your settings, so Claude may tidy this file itself.

## Measuring

**Length:** 60 sessions across the three projects, or until **2027-01-21**, whichever comes first. I said two weeks, but that would be too few sessions. At December's pace, `growthq_us` and `muninn` alone reach about 50 by January 21.

**A session counts if** its transcript shows the lessons loaded after `apply`, you typed a prompt that Claude answered with them loaded (transcripts mark your messages with `origin.kind: "human"`; a prompt sent by another agent has no such mark), and it isn't a subagent, an SDK run or about vir itself. A session stored under two folders counts once. One you opened before the trial counts from the moment the lessons load in it. That was added on day one, before anything was counted, because the first real session had been open since December 11.

**A use is** a reply citing `vir:<id>`, or a tool call opening a file in `memory/vir/`. Upkeep doesn't count.

**Judging:** I read each use and mark it helpful, no effect or misleading, with a quote. You confirm the list. I also check 20 sessions with no use for lessons that should have applied, to tell "nothing relevant" from "ignored".

| Result after 60 sessions | Decision |
|---|---|
| Used in at least 6, and at least two thirds of uses helped | **Keep:** design it properly as part of `vir sync-claude` |
| Fewer, or less helpful | **Remove**, and record why |
| Any lesson misled an agent | **Pause that project** and tell you |
| Fewer than 30 sessions by January 21 | **No verdict;** you decide whether to extend |

With 30 to 59 sessions on January 21, the same bar applies as a share: used in at least 10% of them.

In your hook test, a perfect picker found something useful for 14 of 60 messages, so 6 of 60 asks for a bit under half of what's possible. This is a coarse test, not proof: there is no control group, and asking for a citation nudges agents to use the lessons.

## Risks

- **`pripremi.rs` has an unfinished test.** Step 0 cut its `CLAUDE.md` from about 56,000 tokens to under 1,000, but only on local `main`. Worktrees start from `origin/main`, which still has the full file. Measured on 2026-12-24, none of the 10 sessions from November 23–30 and none of the 11 from December loaded the short version. If Step 0 goes live during this trial, both change at once, so don't switch it on halfway: do it before `apply` or after the trial ends. The project also had only 13 sessions of yours in December, against 21 for `growthq_us` and 23 for `muninn`.
- **Claude's own memories.** `apply` and `remove` touch only the lines vir wrote and the `memory/vir/` folder. A memory Claude writes inside the section is kept, and both commands back up the index first. If the markers are missing or damaged, they stop and change nothing.
- **Lessons coming back as new notes.** vir already skips the text Claude Code loads at startup, but a note an agent opens appears in the transcript as tool output, like a `vir_query` result does today.

## Tests

- `apply` then `remove` returns `MEMORY.md` byte for byte.
- `remove` keeps lines Claude added outside the markers during the trial.
- A second `apply` doesn't add a second section.
- Damaged markers, or an index over the limit, change nothing.
- Flagged notes are left out unless verified.
- `report` counts a citation and an opened note, and ignores subagents, SDK runs and duplicate copies.

## Calls I made, please check

1. Throwaway code in `eval/` instead of a `vir` command.
2. All lessons, not only gotchas, with you deleting weak lines.
3. Asking agents to cite the lesson, which makes use countable but nudges it.
4. 60 sessions instead of two weeks.
5. The pass mark: 6 of 60, two thirds helpful.
