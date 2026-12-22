# Memory hook design

Status: **not building.** Approved 2026-12-22 with the replay as the gate; the replay failed the same day. Code checked at `8e1e358` (v0.40.0).

## Replay result (2026-12-22)

Judge: Haiku 5.5 through `claude -p`, one run over the 60 labelled messages. The prompt was fixed beforehand on 34 other real messages and 6 made-up ones.

| | Result | Bar | |
|---|---|---|---|
| Found a useful note | 10 of 14 | at least 10 | pass |
| Spoke when nothing was useful | 13 of 46 | at most 4 | **fail** |

- It spoke 23 times and was useful in 10 (43%). The keep rule needs two thirds.
- Rereading the 13 false alarms, about 4 were debatable. Counting all 4 as useful still leaves 9, so the labels don't decide this.
- Two shorter prompts were worse on the other messages: a strict one never spoke, even for made-up requests with an obvious match, and a mild one spoke on almost half, mostly noise.
- The median call took 4.8 s, the slowest 10.2 s.

**Reopen only with** a different judge or trigger, a new labelled set (this one has been used), and the same bars. The rest of this doc is the design as approved.

**The ask:** a Claude Code hook that adds the few most relevant notes when you send your first message, and stays silent when nothing matches well.

**The answer:** search scores can't do the "stays silent" half. I measured it, and no cutoff separates useful notes from noise. A small model reading the project's one-line lessons might. So approve one thing now: a replay of about 60 small Haiku calls on messages I have already labelled. Build the hook only if that passes.

## Why

Agents called vir in 3 of 174 December sessions outside this repo, although all of them had the tools and the instruction. Notes that wait to be asked for don't get read.

**Goals**
- Give Claude up to 3 notes that matter for the first request, in the main checkout and in worktrees.
- Say nothing in most sessions.
- Never delay, block or break a message.

**Non-goals:** Codex, later messages, notes from other projects, articles and PDFs, the journal.

**It fails even if it works technically when** most of what it adds is ignored, or when you start skipping past it. One wrong note trusted is worse than ten missing.

## What the measurement showed

I replayed real first messages against the real vault, using only notes that already existed when each message was sent. From 387 distinct messages I read 80: 60 from projects with usable notes, 20 from projects without. **I was the only judge**, working from each note's title and one-line lesson, so treat the counts as rough.

For the 60 messages with project notes:

| Method | Adds something | Adds something useful |
|---|---|---|
| Perfect picker (me, reading every lesson in the project) | 14 | 14 |
| Search top 3, raw cosine ≥ 0.50 | 48 | 10 |
| Search top 3, raw cosine ≥ 0.60 | 24 | 5 |
| Search top 3, raw cosine ≥ 0.65 | 10 | 3 |
| Search top 3, raw cosine ≥ 0.70 | 2 | 1 |
| Top 5 gotchas, as in the CLAUDE.md block | 45 | 1 |

- **The score carries almost no signal.** A useful note outscored a useless one 58% of the time; a coin flip gives 50%. Long messages score high against everything: the median best score is 0.72 above 2,000 characters and 0.54 under 30.
- **Other scoring didn't rescue it.** On the notes already judged, nomic's query prefixes, correcting for notes that match everything, and keyword scoring were little better. Matching on the lesson line looked best, so I judged its own top 3 too: at 0.60 it added notes to 18 messages and was useful in 4.
- **Search does rank usefully.** Its top 5 held a useful note in 13 of the 14 cases. It just can't tell when to stay quiet.
- **Other projects' notes never helped:** 0 of 175.
- **Serbian messages mostly match the same few notes.** Searching the whole vault, one note was in the top 3 for 58 of 70.
- **Search speed is fine:** about 0.3 s from process start, 0.8 s when Ollama has to load the model.

**A bigger gap than the hook:** of 183 first messages since 24 November, 127 were in projects still undecided in vir. Only 56 were in projects with any notes. `vir projects include` would reach more sessions than this hook can.

## Approaches

1. **First message with a score cutoff (as asked).** Simplest, but at 0.60 it is noise 19 times out of 24. Rejected.
2. **First message with a small model as judge. Recommended, if the replay passes.** It can answer "none", reads Serbian, and needs no Ollama. It costs one Haiku call per first message, and its accuracy is unmeasured.
3. **Project notes at session start.** No model call, but never silent. The top 5 gotchas helped 1 message in 60. Listing every lesson could reach the 14, at up to about 3,000 tokens per session, which `docs/context-minimalism-2026-10.md` argues against.
4. **Get the CLAUDE.md block into worktrees.** Only 2 of the 21 git repos that have the block have committed it. Committing fixes that; where CLAUDE.md is gitignored, list it in `.worktreeinclude`. Nearly free, but it carries the same top 5, and in a public repo it publishes private lessons. Worth doing for the pointer line, not instead of this.

**Relation to `journal-v1.md` M3:** this builds its `vir hooks install`, with this one hook. `vir brief` stays unbuilt and can use the same installer.

## Design

**Step 0, the replay.** Send the 60 labelled messages through the judge. **Pass:** it finds a useful note in at least 10 of the 14, and speaks on at most 4 of the other 46. That is about 71% useful, just above the keep rule below. With only 14 positive cases this is a coarse filter, not proof. If it fails, stop and build nothing.

**Trigger.** `UserPromptSubmit`, which fires on every message. It counts as the first only if the transcript has no assistant line yet. Resumed, forked and compacted sessions therefore stay silent, and a session after `/clear` counts as new. It also skips subagents, slash commands and vir's own calls. Those already run with `--safe-mode`, which turns hooks off; an environment flag set by vir backs that up.

**Which notes.** The project comes from the transcript folder through `projectNameFor`, which already maps worktrees to their repo. Notes that `sync-claude` keeps out of CLAUDE.md are kept out here by the same rule (`flaggedNotePaths`), today 115 of 345. No notes left means no model call.

**Selection.** The judge gets the message (scrubbed, first 4,000 characters) and one line per note, newest 80. It is told that most requests need nothing, and returns up to 3 numbers or `NONE`. There is no embedding, no cutoff and no TF-IDF fallback, so Ollama being down changes nothing.

**Timing.** The hook runs with `async: true`, so your message is never held up. Similar Haiku calls take 4–11 s. The notes arrive while Claude is working; vir drops them after 20 s.

**What Claude sees** (made-up example):

```
Notes from past sessions in this project that may apply (from vir).
Check before relying on them; ignore any that don't fit.
- Run the migration before deploying the API: it reads the new column on boot.
  [transcript-supported, 2026-11-03] /path/to/vault/gotchas/migrate-before-deploy-1a2b3c4d.md
```

**Install.** `vir hooks install` shows the change to `~/.claude/settings.json`, asks, then adds one entry and leaves other hooks alone. `vir hooks uninstall` removes only that entry. The command pins absolute node and `cli.js` paths, like the daemon, because `vir` under the wrong Node crashes with exit 1.

**Failure.** Any error, timeout or missing file means no output and exit 0. It never exits 2, which would block your message. Because silence hides breakage, `vir doctor` warns when the pinned paths are gone.

**Logging.** One line per first message in `~/.vir/queries.jsonl` with source `hook`: the notes picked, or why it stayed silent. It respects `logQueries`.

**No feedback loop.** Claude Code stores hook text as `attachment` lines, and vir's parser skips those. I checked this against real transcripts.

## Keep or remove

Review on **2027-01-31**, or four weeks after install if it ships later. At recent volume, even a perfect judge would speak about 13 times in four weeks.

**Keep it if** it spoke at least 8 times and you call at least two thirds of those useful, reading them in `vir queries`. Otherwise uninstall it and delete the code.

## Tests

- First message fires; a second message, resume, fork, slash command and subagent do not.
- A worktree resolves to its repo; a project with no notes makes no model call.
- Flagged notes never reach the judge, unless you verified them.
- `NONE`, garbage, a timeout and a missing database all give empty output and exit 0.
- Install twice gives one entry; uninstall leaves other hooks untouched; broken settings JSON is refused.
- A transcript with the injected text produces distill input without it.

## Left to the builder

- Judge prompt wording, tuned only on messages outside the 60.
- A short timeout for `callClaudeCli`, which is fixed at 10 minutes today.
- The log record's shape: its `source` and `method` types don't allow these values yet.
- Checking on the current Claude Code version that async output arrives mid-turn. The docs say "next conversation turn"; one older local transcript shows it landing between tool calls. **If it waits for your next message, come back to this design before building further.**
- Whether headless `claude -p` sessions fire it, and how to skip them. No documented signal exists.

## Calls I made, please check

1. **A model judge instead of a score cutoff.** It uses your Claude subscription: about two small calls a day for your own sessions, more if agent-started sessions count.
2. **Notes arrive a few seconds late** rather than holding up your first message.
3. **Same project only, at most 3 notes,** flagged notes excluded.
4. **The pass bar (10 of 14, at most 4 of 46) and the keep rule (8 times, two thirds useful).** Both are judgement calls.
