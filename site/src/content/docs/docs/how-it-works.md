---
title: How it works
description: The pipeline from transcript to note — filtering, classification, distillation, and what a note is made of.
---

## The loop

```
coding-agent sessions → vir → your notes (markdown) → CLAUDE.md / AGENTS.md → better sessions → …
```

Sessions become notes. `vir sync-claude` feeds the best notes back into your project's CLAUDE.md (and AGENTS.md, where one exists), with a diff and your confirmation. The next session starts knowing what the last one learned. A daemon keeps the loop turning.

## The pipeline

Each `vir run` does five things in order:

1. **Scan.** Walk `~/.claude/projects/**/*.jsonl` (and `~/.codex/sessions/`, when Codex is on) and hash every file. A session is only reprocessed if its content changed, so reruns are idempotent and free.
2. **Filter.** Drop what isn't yours before any paid call (details below).
3. **Scrub.** Strip API keys, bearer tokens, absolute paths, and emails from what's left.
4. **Classify.** A cheap Haiku call reads the prose of the session looks at how it started and how it ended, and returns a category, topic, project, themes, confidence and a value from 0 to 3 for what a note would be worth. 0 and 1 are dropped here, with the reason recorded.
5. **Distill.** The full transcript, with what you typed and the tool calls (large outputs trimmed), goes to the distill model, which writes the note body: a summary that first says what the session was and then states the most important thing it established, the lessons as concrete claims, and a line of context. A reply that isn't a note, such as a refusal, is never saved: it counts as a failure and is retried up to three times.

Every step records its outcome in `~/.vir/vir.db`, so nothing is silently skipped.

## What gets filtered, and why

On the author's machine, 6,765 transcripts produced notes from 801 sessions (December 2026). That ratio is the point: most of what Claude Code writes to disk isn't a session you drove.

| Skipped as | What it is | Reversible? |
| --- | --- | --- |
| `workflow-transcript` | Phases of a multi-agent workflow | Yes — `workflowTranscripts: "include"` |
| `sidechain-transcript` | Subagent runs nested under a session; Codex subagent and review threads | Yes — same knob |
| `agent-transcript` | Headless SDK agents (reviewers, verifiers); headless `codex exec` runs | Yes — `agentTranscripts: "include"` |
| `project-excluded` | A project you excluded in `vir projects` | Yes — `vir projects include <name>` |
| `project-pending` | A project you haven't decided on | Yes — decide |
| `not-kept` | The classifier rated a note's worth 0 or 1 of 3. The reason is in `daemon.log` and the database | No |
| *(no reason)* | Low-signal by the free filter, or dropped before 0.44.2 | The second kind: `vir reconcile --not-kept` |

Detection is structural — directory shape and the first line's `entrypoint` field for Claude Code, the `session_meta` line's `source` for Codex — so it costs nothing and runs before the classifier. Flipping a knob re-enters the transcripts on the next run without `--full`.

## Anatomy of a note

```markdown
---
topic: "kie-200-error-body"
aliases:
  - "kie-200-error-body"
category: gotcha
project: "growthq"
session_id: 4f2a9c31-7d0e-4b8a-9c55-1e2f3a4b5c6d
date: 2026-12-19T09:14:22.000Z
confidence: 0.86
lesson: "Read the code field in a Kie.ai response body before trusting res.ok; failures arrive as HTTP 200."
themes:
  - "kie-error-handling"
  - "retry-safety"
branches:
  - "fix/blank-posts"
models:
  - "claude-opus-5-5"
---
Project: [[growthq]]
Category: [[gotcha]]

## Summary

This session debugged image generation failing silently in growthq's post
pipeline. The Kie.ai endpoint answers HTTP 200 even when generation fails: the
error arrives in the body as `{code: 402, msg: …}`, so `response.ok` never
catches it …

## What Was Learned

- **Check the body's `code`, not the HTTP status** — the client now throws on
  an in-body 4xx before trusting `response.ok`. Chosen over retrying on empty
  content, which hid insufficient-credit failures …

## Context

The generation queue had been producing blank posts for two days …

## Related

- [[retry-with-backoff-0c91be7a|retry-with-backoff]]
```

- **`topic`** is the title, chosen by the classifier after the single most durable lesson in the session — that's what makes retrieval rank a pointed note above a diary.
- **The body opens for two readers.** The first summary sentence says what the session was, for you skimming it a month later; the second states the single most important thing it established, with the file, number or constraint that carries it, for the session that retrieves it. That order came out of a blind test on real transcripts: a human preferred the orienting opener 14 to 1, a model reader preferred specifics-first 14 to 0, and the prompt that asks for both was the only one neither rejected. One grader and fifteen transcripts — a measurement, not a proof. Decisions in the lessons say what was chosen and what it was chosen over.
- **`category`** is one of four: `pattern`, `gotcha`, `decision`, `tool`. It's also the folder the note lives in.
- **`confidence`** is how sure the classifier is of the topic and category. The Obsidian plugin renders low-confidence notes dimmer.
- **`lesson`**, on gotchas, is the takeaway as one sentence, phrased as a rule. It's the line `vir sync-claude` puts into CLAUDE.md.
- **`models`** lists the models that ran the session, most used first. Recorded because a lesson learned under one model may not hold under another. Codex sessions don't have it yet.
- **`session_id` + `date`** are provenance: every claim traces back to the exact session that produced it.
- **`## Related`** is built from embedding neighbors, never from the model's guesses. On a real vault, 1 in 2,261 model-suggested links resolved; neighbor links resolve by construction.
- **`aliases`** lets a bare `[[kebab-topic]]` reference resolve in Obsidian even though the filename carries a hash suffix.

## Quality controls

Auto-distilled notes can be wrong, and a wrong note that reaches CLAUDE.md makes sessions worse, not better. The controls, in the order they apply:

- Transcript and project filtering before any API call.
- The value rating between classify and distill. Until 0.44.2 this was a confidence cutoff of 0.6 that threw away useful sessions; on 25 sessions labeled useful by hand, the old prompt kept 6 and the new one all 25. `vir doctor` shows how many sessions weren't kept.
- `vir review` — walk new notes, approve, edit, or reject. Verified notes get a ranking boost in retrieval; rejected ones move to `.rejected/`, recoverable.
- `vir audit --transcript` checks each note against [the session it came from](/docs/keeping-it-current/#check-notes-against-their-sessions). Search shows the result, and contradicted notes stay out of CLAUDE.md.
- `vir lint` flags orphans, stale notes, dead links and contradictions; `vir dedupe` merges near-duplicates.
- `vir sync-claude` never writes without showing the diff first.
- Everything is a markdown file. Read it, edit it, delete it.
