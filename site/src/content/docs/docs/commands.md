---
title: Commands
description: Every vir subcommand with what it costs.
---

`free` = no model call. `cheap` = a few small calls. `$$` = a full distill-sized call per item. Every command takes `--help`.

## Ingest

| Command | Cost | |
| --- | --- | --- |
| `vir init` | free | Setup wizard: coding agents, provider, models, vault, project triage |
| `vir run` | cheap–$$ | One pass over new sessions (what the daemon runs) |
| `vir run --dry-run` | free | Per-session estimate, exit before any call |
| `vir run --full` | $$ | Ignore the cache, reprocess everything |
| `vir run --rewrite-only` | free | Re-render notes from stored content, no scan, no calls |
| `vir run --articles-only` | $$ | Only the article phase |
| `vir run --pdfs-only` | $$ | Only the PDF phase |
| `vir run --yes` | | Skip the >20-sessions confirmation |
| `vir run --force-model haiku\|sonnet` | | Override the distill model this run |
| `vir run --only <project>` / `--exclude-project <p>` | | Scope one run; records nothing |
| `vir reconcile` | $$ | Retry sessions that failed; `--force` includes parked ones. `--dry-run`, `--yes` |
| `vir reconcile --not-kept` | $$ | Retry sessions dropped before 0.44.2, oldest first, 25 at a time (`--limit <n>`). `--dry-run`, `--yes` |
| `vir ingest --source muninn <file>` | free | Add a Muninn meeting note to `meetings/`. `--with-transcript` |
| `vir ingest --source capture <file>` | free | Add a saved link or note to `captures/`. `--remove <id>` takes one out |
| `vir bridges` | free | Link captures and meeting notes to unusually close notes in other sources. `--dry-run` |
| `vir calibrate <sessionId>` | $$ | Distill one session to stdout, write nothing. `--model` |

## Triage

| Command | Cost | |
| --- | --- | --- |
| `vir projects` | free | Per-project decisions, counts, pending cost. `--json` |
| `vir projects include <name>` / `exclude <name>` | free | Change one decision |
| `vir review` | free | Approve / edit / reject new notes. `--all`, `--project`, `--limit` |
| `vir review --restore <note>` | free | Put one rejected note back out of `.rejected/` |
| `vir audit` | cheap | A model judges every note: keep / verify / merge / reject. `--project`, `--limit`, `--all`, `--model` |
| `vir audit --transcript` | $$ | Check each note against the session it came from: supported, unbacked or contradicted. `--dry-run`, `--project`, `--limit`, `--all` |
| `vir audit --dry-run` | free | Notes, batches and estimated cost, no model call |
| `vir review --audited` | free | Walk the notes `vir audit` flagged, worst first, with its reason |
| `vir review --json` | free | Non-interactive review for the Obsidian plugin: `--audited` lists the queue; `--approve`, `--reject`, `--restore` act on one note |
| `vir audit --apply-rejects` | free | Move fresh reject verdicts to `.rejected/`, asks first, reversible |
| `vir lint` | free–cheap | Everything but `--contradictions` (Haiku) is free. `--orphans` and `--stale` run one check |
| `vir lint --links` | free | Links to notes that were retitled, rejected or pruned. `--fix` drops them and fills each Related list from the nearest notes |
| `vir lint --strays` | free | Note files with no live DB row. `--fix` moves them to `archived/` |
| `vir lint --legacy-related` | free | Pre-0.12.0 notes whose Related holds content a rewrite drops. `--fix` |
| `vir dedupe` | cheap | Interactive duplicate detection and merge |
| `vir prune` | free | Dry run: agent-derived notes to demote. `--apply`, `--restore` |
| `vir prune --duplicates` | free | Dry run: keep one note per session that was distilled under two project folders. `--apply` |
| `vir connect --dry-run` | free | Lessons you keep re-learning: clusters, candidates, estimated cost. No calls |
| `vir connect` | cheap | Propose those lessons as cited rules (≤ `connectMaxCandidates` calls, asks first). `--yes`, `--reconsider <slug>` |
| `vir review --insights` | free | Accept, edit or reject proposed rules; accept or keep new evidence on accepted ones |

## Retrieve

| Command | Cost | |
| --- | --- | --- |
| `vir query "<question>"` | cheap | Search + synthesize. `--json`, `--limit` |
| `vir queries` | free | Retrieval report: method split, dead-weight notes. `--json`, `--top` |
| `vir compose "<topic>"` | $$ | Topic page from related notes. `--dry-run`, `--limit`, `--model` |
| `vir dream <project>` / `--all` | cheap | Rebuild a project's [reference page](/docs/keeping-it-current/#project-reference-pages). `--dry-run`, `--force`, `--min-notes <n>`, `--model`, `--yes` |
| `vir summarize <project>` / `--all` | cheap | Runs `vir dream` |
| `vir summarize --week [N]` / `--month [N]` | cheap | Period digest |
| `vir embed` | free | Embed notes with the detected provider. `--force` re-embeds all |
| `vir embed --setup` | free | Install the local embedding provider |
| `vir mcp install` / `uninstall` / `status` | free | Register with Claude Code. `install --scope user\|project`; `install --target codex` prints the Codex config instead |
| `vir mcp` | free | Run the MCP server over stdio |

## Records and checks

| Command | Cost | |
| --- | --- | --- |
| `vir journal [date]` | free | [Daily record](/docs/keeping-it-current/#daily-journal) of what got done, per project. `--since <date>`, `--all`, `--stdout`, `--tz` |
| `vir drift [path]` | free | [Where CLAUDE.md and README no longer match the code](/docs/keeping-it-current/#docs-drift). `--doc <file>`, `--only <doc>`, `--stdout`, `--json`, `--report <file>`, `--tz` |

## Sync and operate

| Command | Cost | |
| --- | --- | --- |
| `vir sync-claude [project]` | free | Diff, confirm, write between VIR markers in CLAUDE.md and existing AGENTS.md; accepted rules get their own y/n each. `--dry-run`, `--force`, `--global`, `--no-agents`, `--agents-only`. `--backfill-lessons` (cheap, asks first; `--yes`) writes a lesson for older gotchas first |
| `vir schedule install` / `uninstall` | free | Daemon. `--run-now` |
| `vir status` | free | Knowledge base breakdown + daemon state |
| `vir report [path]` | free | Write a local page of what keeps going wrong in a project: errors seen in 3 or more Claude Code sessions, how much loads at the start of each one, and instructions that no longer match the code. Needs no setup or API key. `--no-open` |
| `vir ui` | free | Open a local page: what vir is connected to, projects waiting for a decision, recent activity. `--no-open` |
| `vir doctor` | cheap | 13–22 install and config checks. `--json` |
| `vir notifications` | free | Allow vir's macOS notifications and send a test |
| `vir cost` | free | Actual spend from cost.log. `--since`, `--top`, `--by-session` |

`vir query --json` and `vir doctor --json` are stable contracts consumed by the [Obsidian plugin](/docs/obsidian-plugin/). Other `--json` outputs are for scripting and may change.
