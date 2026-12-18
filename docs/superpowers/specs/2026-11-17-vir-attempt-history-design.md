# Attempt history design

Status: **parked, except model provenance** (2026-12-18). Code references were checked against `main` at `8de61ef` (v0.37.0).

**Decision (2026-12-18):**
- **Built:** M1 step 1, model provenance (`models:` in note frontmatter, from the Claude Code parser). It's built now because transcripts are deleted after ~30 days, so a model that isn't recorded is lost for good.
- **Parked:** the Attempts section, problem threads and consumers. The vault data didn't justify them:
  - 38% of the 356 live notes already mention failed or abandoned attempts in prose (keyword scan).
  - Only ~8 of 139 logged queries ask about history.
  - Query volume fell from 51 in October to 10 so far in December.
  - M2 overlaps `vir connect`, which already groups recurring lessons across sessions.
- **Reopen when:** history questions show up in `vir queries`.
- **Not built from M1 step 1:** the `sessions.models` DB column. Frontmatter alone is enough until something reads the model from SQLite.

Source: Yu et al., *Self-Improvement Memory Enables Continual Recursive Self-Improvement*, arXiv 2611.18856 (Google, Nov 2026).

## Why

Today a vir note keeps **what was learned**:
- the distill prompt's `## What Was Learned` bullets
- a one-line `lesson` for gotchas
- dream's ≤30-word claims

It doesn't reliably keep **what was tried, what it was expected to fix, and what actually happened**. The paper tests exactly that difference. Its harness optimizer kept going after a model or benchmark change, with three kinds of memory:

| Memory carried over | Result vs no memory, same starting harness |
|---|---|
| Root causes only (≈ vir's claims and lessons) | mixed: −1.82 to +2.40 points |
| Root cause + each attempt's rationale, predicted fix, observed result, provenance | ahead in 10 of 10 settings, by 2.4–11.3 points |

What carries over to vir:
- **The history around a claim is what helps.** The diagnosis alone sometimes hurt.
- **Recorded failures matter.** They stop a later run from repeating them.
- **Provenance matters.** A rule learned under one model can be wrong under another. In Table 2 of the paper, harnesses tuned for one model scored below the untuned seed when averaged over three models. vir doesn't record the model at all today: `ParsedSession` (`src/pipeline/types.ts:14`) has no model field, though transcript lines carry `"model":"claude-opus-5-5"`.
- **Without history, an agent misreads inherited code.** In the paper, a run with no history decided an inherited completion check was its own round-1 work, then spent two rounds fixing deadlocks it caused.

What does **not** carry over, and what this design must not assume:
- The paper's margins are small in absolute terms: 2.36 points in coding ≈ 4 runs out of 165, under one task. Outside coding, there's one run per setting.
- The paper never compared against plain free-text history (commit messages, notes). It shows "some structured history beats none", not that the structure is what wins.
- Its recorded predictions were mostly wrong on the new benchmark (P8: 0 of 4, P3: 1 of 4). The value was the reasoning trail, not the predictions being accurate.
- SIM was read **in full** every round. vir serves notes through retrieval (top-8, MMR), and the paper says nothing about whether the benefit survives that.

So we build this as a bet with an eval gate, not a port.

## Goals, non-goals, anti-goals

- **Goal (M1):** each note records the attempts a session made, each with:
  - its expected effect, stated in the session *before* testing
  - its observed result, backed by a verbatim quote that code checks against the transcript

  Plus the model(s) the session ran on.
- **Goal (M2):** attempts on the same recurring problem link across sessions, so retrieving one note brings back the thread.
- **Goal (M3):** consumers use the history. `vir_query` synthesis and the dream page say what was tried before, whether it worked, and on which model.
- **Non-goals:**
  - re-distilling the existing vault in v1 (new sessions only, plus an opt-in `reconcile`)
  - changing CLAUDE.md sync
  - an automatic "this rule is stale under the new model" verdict
  - capturing rejected candidates that were never run (the paper doesn't either)
- **Anti-goals:**
  - **Hindsight predictions.** An "expected" written after the result is worthless and actively misleading. If the session didn't state it first, the note says *not stated*.
  - **Invented outcomes.** No result is shown as verified without a code-checked quote.
  - **Bloat.** At most 5 attempts per note; trivial retries (typo fixes, reruns) don't count. CLAUDE.md doesn't grow.

## Approaches considered

1. **Add an `## Attempts` section to the distill prompt (chosen for M1).** The distill call already reads the full scrubbed transcript, so this adds output tokens only. The prompt is pinned byte-for-byte to its blind-tested text (`eval/distill/prompts.test.ts`), so the change has to go through the existing A/B harness as a challenger. That's the gate we want anyway.
2. **A separate "attempts" stage, like `lesson`.** It leaves the pinned prompt alone, but it must re-read the transcript, roughly doubling input cost per session. Unlike lesson and title, it can't read off the finished note: the note's "be concise" rule already drops failed attempts. **Fallback** if (1) makes the rest of the note worse in the A/B.
3. **Infer attempts from journal events** (commits, task updates). Free and deterministic, but it sees *that* something was done, not what it was expected to fix or whether it worked. Used as a cross-check in eval, not as the source.
4. **Problem threads as Obsidian pages per problem.** Deferred. Threads live in SQLite and render into the existing dream page and query output, so there's no parallel page system (same reasoning as `vir dream`'s approach 1).

## Design

### M1: Capture

**1. Model provenance (free, no LLM).**
- The parser collects the distinct `message.model` values from assistant lines, most frequent first.
- They're written to frontmatter as `models: [claude-opus-5-5]` and stored in a new nullable `sessions.models` column. Additive migration; read-only consumers guard it with `columnsOf`, as for `lesson`.
- Subagent/sidechain models are left out. They're already filtered as transcripts.

**2. The `## Attempts` section.** The challenger prompt adds, after `What Was Learned`:

```
## Attempts (only if the session tried something to fix, decide or build, and checked it)
- **Tried:** <the change, with the file, command or value>
  **Expected:** <what it should fix or show, as said BEFORE testing> | not stated
  **Result:** worked | failed | partial | untested — <what happened, with specifics>
  **Evidence:** "<verbatim quote from the transcript showing the result>"
```

Prompt rules:
- At most 5 attempts, in session order.
- Leave out reruns and typo fixes.
- A failed attempt that was later superseded is still listed. That's the point.
- No section at all when nothing was tried and checked. Most `tool` notes will have none.

**3. Code checks, not trust.** This follows the dream rule: the model selects, code verifies. `src/pipeline/attempts.ts` holds a pure `parseAttempts` + `verifyAttempts`:
- **Evidence:** the quote must appear in the scrubbed transcript (whitespace-normalised, ≤200 chars). Otherwise the result is rewritten to `unverified — <text>` and the quote is dropped.
- **Expected-before-result:** when the model gives a quote for *Expected* (optional field `**Expected quote:**`), its first match must come **before** the evidence quote's match. Otherwise *Expected* becomes `not stated before testing`. This is the deterministic stand-in for the paper's "predictions are recorded before evaluation".
- **Caps:** more than 5 attempts are cut to the first 5. A malformed section is dropped whole; the note still writes.
- Counts (`attempts_total`, `attempts_verified`, `expected_prestated`) go into the run summary and `--json`, so drift is visible.

**4. Storage.** The section stays in the note body. Retrieval embeds and returns the note as one unit, so an attempt always comes back with the claim it supports. M1 adds no new table.

### M2: Problem threads (cross-session)

This is the paper's grouping mechanism, kept as simple as its implementation (paper Appendix D.1): **the model decides matches; identical names merge; no similarity model.**

- **At distill time**, the prompt gets the project's open problem names (at most 30, most recently active first). Each attempt adds `**Problem:** P12` or `**Problem:** new: <root-cause name, ≤12 words>`.
- **Code checks** that a cited id exists in that project. If it doesn't, the attempt becomes a new problem.
- **New tables** (additive):
  - `problems(id, project, name, opened_session, opened_at, aliases)`
  - `attempts(id, problem_id, session_path, ordinal, tried, expected, result, evidence, verified, models, date)`
- **No status column** (house rule, see `sessions`). Status is derived:
  - `resolved` if the latest attempt `worked` and was verified
  - `stale` if there's no attempt in 60 days
  - otherwise `open`
- **Serving gate:** attempts from pruned, rejected or audit-flagged notes are hidden by the same `servingGate` rules as their note.
- **Merging:** `vir dedupe`, extended or as a sibling command, can merge two problems. The old id goes into `aliases`, like the paper's `P6 → P5`. Attempts are never deleted.

### M3: Consumers

- **`vir_query`:** when a hit note's attempts belong to a problem, the result appends that thread's other attempts. At most 5, newest first, each with date, model and result.
  - The synthesis prompt gains one rule: *say what was already tried and whether it worked; when the attempt ran on a different model than the asker's, say so and treat it as weaker evidence* (the paper's prompt rule 8).
  - An optional `model` input lets the calling agent pass its own model. Claude Code doesn't send it automatically.
- **Dream page:** a fifth entry kind, `tried`, renders one open problem as "tried X (failed, Opus 5.5, 2026-10-02), then Y (worked)". Each part has its own checked quote, so dream's validator applies unchanged.
- **CLAUDE.md sync:** unchanged. A gotcha's `lesson` stays one line. Its source note now carries the history for anyone who follows it.

## Evaluation gates

Each milestone ships only if its gate passes. The rules are fixed here, before any run.

| Gate | Measured on | Pass rule |
|---|---|---|
| G1: note quality not worse | existing blind A/B in `eval/distill` (`RUBRIC.md`), challenger vs pinned prompt, the same 25 sessions | challenger wins or ties ≥ 50% of pairs, and no rubric criterion loses by more than 3 pairs |
| G2: attempt fidelity | 25 sessions hand-labelled for attempts (by Djole, not a model) | attempt recall ≥ 0.7; **0** verified attempts with a wrong result; `expected_prestated` share reported, no threshold |
| G3: usefulness | `eval/usefulness`, plus a new question type: "was X tried in project Y, and what happened?", taken from later sessions that repeated an earlier attempt | non-inferiority on existing questions (the D3 rule from the usefulness spec), and Δrecall > 0 on the new type |
| G4 (M2): thread precision | 50 random attempt→problem links, hand-checked | ≥ 80% correctly linked; wrong links < 10% |

If G1 fails but G2 would pass, switch to approach 2 (separate stage) and re-run G1 on the untouched prompt.

## Cost

- **M1:** output tokens only. Notes average ~540 words; an Attempts section is estimated at +60–150 words when present. The distill `max_tokens` (2500) has headroom. Measure actual cost in the G1 run before shipping.
- **M2:** about 30 problem names (~400 tokens) added to each distill prompt for the project, plus SQLite writes.
- **M3:** about 5 attempts (~300 tokens) added to synthesis input per hit with a thread.

## Milestones

- **M1:** models provenance, Attempts section, `attempts.ts` verification, G1 + G2.
- **M2:** problems/attempts tables, problem citation at distill, `reconcile --attempts` backfill for opt-in projects, G4.
- **M3:** vir_query thread expansion + synthesis rule, dream `tried` kind, G3.

## Open questions for review

1. **Expected-quote check.** Is "expected must be quoted and appear before the evidence" too strict? Sessions often state intent loosely ("let's see if this fixes it"). The alternative is to keep *Expected* unquoted and label it `unchecked`.
2. **Which categories?** All four, or only `gotcha` and `decision` (like `lesson`, which is gotcha-only)? `pattern` and `tool` sessions rarely test a hypothesis.
3. **Backfill.** Re-distilling the existing ~600 notes is paid. M1 says new sessions only. Should high-traffic notes (by `buildNoteUsage`) get an opt-in backfill?
4. **The `model` input on `vir_query`.** Worth adding when agents may not pass it, or derive "current model" from the latest session in that project instead?
5. **The 60-day `stale` window** is a guess. Tie it to the journal's carry rule (7 days) or keep it separate?
6. **The plain-history baseline the paper skipped.** Should G3 add a third arm: notes with a free-text "what didn't work" paragraph instead of the structured section? It costs one more eval run, and it's the only way to know whether the structure earns its complexity.
