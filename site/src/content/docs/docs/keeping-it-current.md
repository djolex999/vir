---
title: Keeping it current
description: The daemon, syncing back into CLAUDE.md and AGENTS.md, and the maintenance commands that keep a vault trustworthy.
---

## The daemon

```bash
vir schedule install            # register
vir schedule install --run-now  # register and run once immediately
vir schedule uninstall          # remove
vir status                      # is it running, when did it last run
```

| Platform | Mechanism | Notifications | Status |
| --- | --- | --- | --- |
| macOS | launchd agent (`~/Library/LaunchAgents/com.github.djolex999.vir.plist`) | Vir.app, shown as "vir" (osascript until allowed; run `vir notifications`) | Stable |
| Linux | systemd user timer (`~/.config/systemd/user/`) | notify-send | Experimental |
| Linux without systemd | crontab entry | notify-send | Experimental |

Cadence is `cadenceHours` in config (default 3). The daemon path never prompts: with more than 20 new sessions it proceeds; with an undecided project it notifies and skips those transcripts as `project-pending` until you decide.

Distill runs are serialized by a lockfile (`~/.vir/vir.lock`), so a manual `vir run` and the daemon can't collide. A session that fails three times in a row is parked until `vir reconcile --force`.

## Back into CLAUDE.md and AGENTS.md

```bash
vir sync-claude              # diff, then confirm
vir sync-claude --dry-run    # diff only
vir sync-claude <project>    # one project
vir sync-claude --global     # only ~/.claude/CLAUDE.md (and ~/.codex/AGENTS.md)
vir sync-claude --no-agents  # leave AGENTS.md files alone
vir sync-claude --agents-only # only AGENTS.md
vir sync-claude --backfill-lessons  # first write lessons for older gotchas (paid, asks first)
```

Each project's block opens with a line telling the agent to check vir before it debugs or changes something there, and points at the project's reference page if it has one. Anthropic's agent-memory research found that telling a model to read its memory first mattered more than having the memory available.

Notes that `vir audit` or `vir audit --transcript` flagged stay out until you approve them in `vir review --audited`; the diff says how many were left out.

Each gotcha's line is the lesson the distiller wrote for it: one sentence, phrased as the rule. Gotchas distilled before that existed fall back to a line read out of the note, which is sometimes background rather than the gotcha. `--backfill-lessons` fixes those without re-distilling: one cheap classify-model call per gotcha that has no lesson yet, after a cost prompt (`--yes` skips it). A note where the model finds no rule keeps its extracted line and isn't asked again.

vir writes only between `<!-- VIR:START -->` and `<!-- VIR:END -->` markers. The rest of the file is preserved byte-for-byte; if there's no block yet, one is appended. Nothing is written without you seeing the diff, unless you pass `--force`.

**AGENTS.md** (since 0.26) gets the same block, in `~/.codex/AGENTS.md` and in project roots, but only where the file already exists; a missing AGENTS.md is never created or listed. It carries the rules you approved for CLAUDE.md, never more, and `--agents-only` writes those without asking about rules.

Project paths resolve flexibly, for both files: `~/projects/<slug>`, `~/projects/<slug>-*`, `~/code/<slug>`, `~/dev/<slug>`, and, since 0.25.1, a folder in any of those whose name slugs to the project (`pripremi.rs` → `pripremi-rs`).

**Rules.** Accepted [recurring rules](/docs/recurring-rules/) go into the same block under `## Rules (from vir)`, but never in bulk: each one is shown as its own hunk with its source notes and needs its own `y`. `n` declines it for good; `s` asks again next time. Under `--force`, `--dry-run`, or without a terminal, rules are listed as awaiting approval and never added.

## Review

```bash
vir review                 # walk new notes: approve / edit / reject / skip
vir review --project <p>   # one project
vir review --all           # include already-verified notes
```

Approve stamps `verified: true` + `reviewed_at` into the note's frontmatter. Verified notes get a ranking boost in `vir query` and MCP. Reject moves the note to `.rejected/` — recoverable, never deleted. `vir review --restore <note>` puts one back.

## Audit

`vir review` walks new notes one at a time. `vir audit` looks at the whole vault at once: it batches each project's notes, so near-duplicates usually land together, and asks a model for a verdict (keep, verify, merge or reject) and a one-line reason per note.

```bash
vir audit --dry-run          # notes, batches, estimated cost — no call
vir audit                    # judge every note without a fresh verdict
vir review --audited         # walk the flagged notes, rejects first
vir audit --apply-rejects    # move fresh rejects to .rejected/
```

Verdicts are suggestions. The audit only writes to the database; `vir review --audited` shows each flagged note with the auditor's reason, and you approve, edit or reject it as usual. A verdict goes stale when the note's content changes, and a note you've approved (`verified: true`) is never audited.

`--apply-rejects` is the one shortcut, and only for rejects: it lists exactly the notes it will move, asks (default No), and stamps them `rejected_by: audit`. Notes you approved or restored are skipped. Every move is undone with `vir review --restore`.

Before trusting it, the rejects were measured: on real later-session questions, Claude answered with and without the rejected notes. Of 34 affected answers, 32 were unchanged, and every worse one traced to retrieval noise, not a lost fact. Details are in the [changelog](/docs/changelog/).

### Check notes against their sessions

The audit above judges a note by its text, so it finds generic notes but not wrong ones. `--transcript` sends each note together with the session it came from:

```bash
vir audit --transcript --dry-run   # notes and estimated cost
vir audit --transcript             # supported, unbacked or contradicted
```

Contradicted notes join `vir review --audited`. The ones agents retrieve most are checked first. It needs the transcript, and Claude Code deletes those after about 30 days, so run it soon after `vir run`, or set `"checkTranscripts": true` to have the background job check up to 20 notes per run. Each note is one paid call, priced like a distill.

## Lint and dedupe

```bash
vir lint                    # every check below, plus strays and legacy Related
vir lint --orphans          # free
vir lint --stale            # free; says how often each note is still retrieved
vir lint --links            # free: links to notes that are gone
vir lint --links --fix      # drop them, fill Related from the nearest notes
vir lint --contradictions   # a Haiku call per pair
vir dedupe                  # interactive near-duplicate merge
```

Dedupe losers go to `archived/`. Merge winners are re-embedded so retrieval matches their new content.

The same session can be distilled twice when a git worktree copies it to a second project folder. `vir prune --duplicates` shows those pairs and keeps one note each with `--apply`; `vir prune --restore` undoes it.

## Project reference pages

```bash
vir dream <project>            # rebuild projects/<slug>.md
vir dream --all --dry-run      # which projects, how many notes, what it costs
```

One model call reads a project's notes together and groups the facts by area. Every entry has to quote its source note word for word, and an entry whose quote isn't in that note is dropped. Entries are marked **confirmed** (you verified the note, or its session backs it up) or **unconfirmed**; the label comes from your checks, never from the model. Notes that disagree are listed under "Needs review".

Agents read the page through `vir_project_summary`. It's capped at 40 entries, is never used as a source for search, and costs nothing to rerun while the notes are unchanged. Projects with fewer than five notes are skipped.

## Daily journal

```bash
vir journal                     # today
vir journal 2026-12-22          # one day
vir journal --since 2026-12-01  # every day with activity since then
```

One file per day in `journal/`, with each project's finished, in-progress, blocked and open work. No model is involved, and every finished line points at a commit or a completed task. Unfinished tasks carry over until they're done, dropped, or untouched for seven days. The facts are copied into vir's database first, so the journal outlives the transcripts. Edits to the files are overwritten.

It covers Claude Code sessions, not Codex yet, and doesn't see `git commit -q`, merges, rebases or commits made outside a session.

## Docs drift

```bash
vir drift              # this repo
vir drift --stdout     # print instead of writing the report
```

Checks every claim in the repo's CLAUDE.md files and root README against the code: paths, npm scripts, the package manager, dependencies, the repo's own commands and flags, and env vars. It lists only what differs, as **stale** (the code has none), **changed** (renamed) or undocumented. No model, no writes to your repo; the report goes to `drift/` in your notes. Agents can ask for the same thing mid-session with `vir_drift`.

## Syntheses

```bash
vir compose "<topic>"          # one topic page from related notes → topics/
vir summarize --week [N]       # period digest → summaries/ (never indexed)
vir summarize --month [N]
```

`vir summarize <project>` still works and runs `vir dream`. All take `--dry-run` (sources + cost, no call). `compose` and the period digests also take `--yes`.
