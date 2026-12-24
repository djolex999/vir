# Retrieval eval harness

Every retrieval change produces a number, not an impression. Roadmap v7 rule 5
("measure before building in Track C"). Gates C4 (prune), C6 (hybrid ranking),
C7 (Haiku re-rank), C8 (time decay), MMR tuning, and the bge garbage-query
threshold.

## Rules the code enforces

- **Code here, data in `~/.vir/eval/`.** The repo is public; queries, labels,
  arm homes and run records carry session content. `noLeak.test.ts` fails if
  any path constant leaves `~/.vir/eval` or git tracks anything that looks
  like eval data. `.gitignore` covers `eval/dist/` and `eval/data/`.
- **Never ships.** `package.json` `files` whitelists `dist/`; this tree
  compiles to `eval/dist/`. Not a `vir` command.
- **Read-only against the real vault and `~/.vir/vir.db`.** Each arm runs in a
  child process with `HOME` set to `~/.vir/eval/homes/<arm>/`, which holds a
  config copy (secrets stripped, paths absolute, query log off) and a
  `vir.db` copy made through SQLite's backup API. Every production path
  constant (`config.ts` `VIR_DIR`, `localProvider.ts` `LOCAL_PROVIDER_DIR`,
  `cost/log.ts`, `search/queryLog.ts`, `pipeline/lock.ts`) derives from
  `os.homedir()`, which honors `HOME`; `runArm.ts` refuses a worker's output
  unless the child reports all of them inside its arm home.
- **Measures the real system.** Arms call `searchWithOutcome` from
  `src/search/retriever.ts`. The bge arm's vectors are written by the
  production `vir embed --force` under the arm's HOME. No ranking is
  reimplemented here.
- **LLM calls run in the parent** (real `HOME`, real `claude -p` auth) and
  land in `~/.vir/cost.log` under `eval-label` / `eval-query-gen` with
  `estimated_cost_usd: null` (subscription quota, per the 0.17.0 convention).

## Commands

```
npm run eval -- queries   [--seed N] [--dry-run]   # build the query set
npm run eval -- homes     [--arm id] [--refresh]   # arm homes (+ bge install/embed)
npm run eval -- pool                               # every arm at top-20 → pooled candidates
npm run eval -- label     [--seed N] [--dry-run]   # judge pooled pairs (dry run: calls + tokens)
npm run eval:spotcheck                             # blind human grading, agreement report
npm run eval -- show      [--per-class N]          # labeled queries with grades and arm ranks
npm run eval -- run       [--seed N]               # every arm at top-8 → ~/.vir/eval/runs/<ts>.json
npm run eval -- arms
npm run eval -- usefulness mine [--max N] [--dry-run]  # mine questions + facts from transcripts → ~/.vir/eval/usefulness/questions.json
npm run eval -- usefulness run  [--seed N] [--dry-run] [--skip-none]
                                                        # full vs ablated (vs none) → PASS/FAIL/NO VERDICT for the audit's fresh rejects;
                                                        # --skip-none drops the report-only no-notes arm (~1/3 fewer answer + grade calls)
npm run eval -- usefulness show                        # summary of the latest usefulness run
```

`usefulness run` re-copies the DB and re-reads the fresh reject set on every
invocation. After a subscription limit, re-run the same command and the
result cache resumes it — but do not run `vir` or `vir audit` in between, or
the reject set and sample change and part of the cache is orphaned.

## Metrics (`metrics/`, all TDD with hand-computed fixtures)

Per arm, per query class, at K = 8 (the `vir query` default):

- **nDCG@8**, gain 2^grade − 1, ideal from the query's full judged pool.
- **recall@8**: share of judged-relevant (grade ≥ 1) notes in the top 8.
- **MRR**: 1/rank of the first relevant hit in the top 8.
- **unjudged@8**: share of the top 8 with no label at all (pool-depth honesty;
  unlabeled counts as 0 in the metrics above).
- **contamination@8**: share of the top 8 whose session row the production
  prune classifier would demote, or whose transcript path is a sidechain or
  workflow (`prune/classify.ts`, `pipeline/projects.ts`). Rows with no
  evidence either way are not counted.
- **garbage**: share of garbage queries returning any hit, split into "passed
  the embedding floor" and "served by the TF-IDF fallback".

A query with no relevant judged note is undefined for nDCG/recall/MRR and
excluded (`n` per class says how many counted), never scored 0.

Arm differences carry a paired bootstrap 95% CI over per-query differences
(2000 rounds, seeded). A CI that crosses zero is reported as no detectable
difference; arms are not ranked on it. Baseline is `nomic-mmr`, production's
configuration until 0.27.0 turned MMR off by default. It stays the baseline so runs
remain comparable; `nomic` is what ships now.

The run record carries git SHA and dirty flag, K, seed, hashes of the query
set, label file and rubric, spot-check agreement, per-arm corpus sizes and
embedding provenance, method split, every per-query number, every
comparison, and each arm's config snapshot. Compare two runs with
`npm run eval:analyze -- diff` (below).

## Query classes

| class | source | tests |
|---|---|---|
| `real` | `~/.vir/queries.jsonl` before `REAL_CUTOFF`, near-duplicates collapsed (Jaccard ≥ 0.6 on retriever tokens) | what people actually ask; report-only until ≥ 20 |
| `identifier` | one or two inline-code identifiers from a sampled live note | lexical recall |
| `conceptual` | `claude -p` paraphrase of a sampled note in the real queries' style, rejected if it shares a rare title token (df/N ≤ 0.05) | semantic recall without lexical leakage |
| `garbage` | fixed out-of-domain list in `queries/garbage.ts` | false positives above each model's floor |

Sampling is seeded (`--seed`, default 20260911). Sources are notes with a live
DB row in a category dir, so every arm can reach them.

## Labels

TREC-style pooling: the union of each arm's top-20 per query. Graded 0/1/2 by
`claude-sonnet-5` against `labels/rubric.md`, at most 10 candidates per call in
seeded-shuffled order. A label is keyed by
`queryId # sha256(query text)[:12] | slug @ sha256(content)[:12]` and carries
the rubric hash: an edited note or rubric invalidates it, and a re-run judges
only what changed. Query ids are positional (`identifier-3`), so the query-text
hash is what stops a rebuilt set from inheriting grades judged for different
text. Every reader of the store (`label`, `run`, `show`, `spotcheck`) goes
through `labels/current.ts`. Labels written before the hash existed count only
if they post-date the set's `createdAt`. `label` and `show` refuse a pool built
from another query set. The spot-check is the anchor: model labels agreeing
with themselves are correlation, not verification.

## Arms

`tfidf`, `nomic`, `nomic-mmr`, `bge`, `bge-mmr`. TF-IDF has no MMR arm because
production applies MMR in the embedding path only. New arms (hybrid, re-rank)
are `ArmSpec` entries once the retriever exposes them as config.

## Run analysis (`analysis/`, Python)

The one Python piece of Vir. It reads run records and never ranks, labels or
measures anything itself: the TS harness above stays the only thing that
calls the retriever. It never ships (a uv project outside `files`) and follows
the same data rule: it reads `~/.vir/eval/runs/` and writes only to
`~/.vir/eval/analysis/`.

```
npm run eval:analyze -- runs                 # list run records
npm run eval:analyze -- verify [run]         # recompute every stored CI; exit 1 on any mismatch
npm run eval:analyze -- diff [old] [new]     # default: the two newest runs
npm run eval:analyze -- report [run]         # summary.md, forest.png, per_query.png
```

Needs [uv](https://docs.astral.sh/uv/); the first call creates
`eval/analysis/.venv` (pandas, matplotlib). Dev checks:
`cd eval/analysis && uv run pytest && uv run pyright` (strict).

- **Same statistics, proven.** `rng.py` and `bootstrap.py` port
  `rng.ts` and `metrics/bootstrap.ts`. `golden.ts` writes their output on
  synthetic inputs to `tests/fixtures/bootstrap_golden.json`. `golden.test.ts`
  (vitest, in CI) fails when the TS code drifts from the fixture, and
  `test_parity.py` fails when the Python drifts from it. Regenerate with
  `VIR_UPDATE_GOLDEN=1 npx vitest run eval/analysis`. `verify` goes further:
  it reproduces every CI in a real run record bit for bit, including the
  shared-RNG draw order across comparisons.
- **diff** subtracts per query (new − old) for every arm in both runs, per class
  and metric, with the same paired bootstrap, seeded from the newer run. It
  refuses runs whose `queriesHash`, `labelsHash`, `rubricHash` or `k` differ,
  because those numbers measure different things. It warns about dirty trees and
  one-sided arms, and lists config keys that changed per arm.
- **report** plots the CIs the run already stores (it recomputes nothing) and the
  per-query nDCG delta against the baseline, so you can see whether a mean
  comes from one query or from many.
- **n ≥ 2 to call a difference.** At n = 1 `pairedBootstrapCI` returns the
  point `lo = hi = meanDiff` and marks it `crossesZero` (one query is not
  evidence). Run records written before that fix stored `false` there, so
  analysis also checks n itself. Classes under 20 queries are flagged
  report-only.

## Distill prompt A/B (`eval/distill/`)

Blind, paired comparison of the production distill prompt (control) against
one challenger, on the transcripts that still exist on disk. Roadmap v7
Track C "note quality unmeasured". Same rules as above: code here, data in
`~/.vir/eval/distill/`, never a `vir` command, never shipped.

- **Seam.** `src/pipeline/distiller.ts` exports `buildDistillPrompt` and the
  `Distiller` constructor accepts `distillPrompt`; production passes nothing.
  `prompts.test.ts` proves the harness's control template renders
  byte-identical to production.
- **Isolation.** Three arm homes under `~/.vir/eval/distill/homes/`
  (`shared`, `control`, `challenger`), each with a config copy (provider
  `claude-cli`, secrets stripped, embeddings off, notifications off) and a
  backup-API copy of `vir.db`. Workers run under the REAL `HOME` because
  `claude -p` keeps its login in the macOS Keychain and cannot find it under
  another home (`CLAUDE_CONFIG_DIR` does not carry it either); the arm home
  is an explicit `--home` argument and the worker refuses a vault outside
  it. Only cost.log lands in the real `~/.vir`, with provider `claude-cli`,
  which the live config never uses.
- **Routing pinned.** Classify runs once in `shared`; both arms read the same
  classification and the same `selectDistillModel` result per transcript.
- **Blind.** `grading-set` writes body-only notes under opaque 8-hex ids in a
  seeded shuffle; `mapping.json` (0600) is not read until `report`. The
  grader shows no arm, no pair, no totals. `judge` scores the same rubric via
  `claude -p` and seals the result; it is a preview, never the result.
- **Rubric** `eval/distill/RUBRIC.md`, SHA-256 in every grade file.
  **Challenger** `eval/distill/CHALLENGER.md`, frozen at v1.1.

```
npm run distill:ab -- run [--dry-run] [--reclassify]
npm run distill:ab -- grading-set [--seed N]
npm run distill:ab -- judge
npm run distill:grade
npm run distill:ab -- report
npm run distill:quick                    # 5-minute forced choice on note tops, 15 pairs
npm run distill:ab -- quick-report       # unblind the quick test
```

## Memory index trial (`eval/memoryTrial/`)

Puts vir's lessons in Claude Code's own `MEMORY.md` for a few projects and counts
whether agents use them. Running since 2026-12-24; ends at 60 sessions or on
2027-01-21. Design: `docs/superpowers/specs/2026-12-24-memory-index-trial-design.md`.
Unlike the rest of `eval/`, `apply` and `remove` edit real files (it backs up
`MEMORY.md` first). Data stays in `~/.vir/eval/memory-trial/`.

```
npm run memory-trial -- plan <project> [--refresh]   # write the lessons to a file you can trim
npm run memory-trial -- apply <project>              # add them to the project's MEMORY.md
npm run memory-trial -- report                       # count sessions and uses, print the decision
npm run memory-trial -- remove <project>             # take everything out again
```
