# `vir ui` design

Status: **built** (2026-12-22); see "Changed while building" at the end. Code checked at `6460f20` (v0.42.0). "This Mac" means Djole's real install, measured the same day.

**The ask:** one page that shows what vir is connected to, which projects it tracks, and what happened recently.

**The answer:** `vir ui` runs vir's free local checks, writes one HTML file to `~/.vir/ui.html`, and opens it. It has no JavaScript, no server and no network requests, and it never calls a paid model. Doctor and status output stay the same.

## What the code says that the plan didn't expect

1. **`vir doctor` is not free.** Its provider check sends a real one-word prompt to the configured model (`diagnostics/doctor.ts:190`, `:221`). The page must not do that, so it reports the last real call and the last failure instead.
2. **Doctor's result can't drive the page.** Checks return `{status, label, detail}`, but "daemon not installed" and "daemon stopped" are both `warn` (`doctor.ts:473`). The page needs the facts underneath.
3. **A Codex check exists but is hidden.** `sessionChecks` (`doctor.ts:319`) prints a Codex row only when `codexSessionsDir` is configured. On this Mac it isn't, although `~/.codex/sessions` exists.
4. **vir can't read this Mac's Codex sessions at all.** All 52 files there end in `.jsonl.zst`, and the scanner takes only `.jsonl` (`pipeline/scanner.ts:39`). Running `vir init` would connect Codex and find nothing. The page must say so. Reading those files is a separate fix.
5. **Existing "read" paths write.** `gatherProjectsReport` opens the database writable, which creates or migrates it (`cli/projects.ts:166`). `loadConfig` can rewrite `config.json` (`config.ts:293`). The page uses neither as is.
6. **The project scan is slow.** `vir projects` took 28 to 36 s here. The scan hashes all 7.7 GB of transcripts, which alone took 10 to 23 s, and the report never uses the hashes.
7. **30 days is not a firm deadline.** 96 main transcripts here are older. Claude Code's docs say desktop-app sessions are kept at any age and that `cleanupPeriodDays` can be changed. The page says "may be deleted", never "expires on".

## Goals and non-goals

**Goals:** answer "is everything connected, and if not, what do I run?" at a glance; put projects at risk of losing sessions first; work on a fresh or broken install.

**Non-goals for v1:** changing anything from the page, auto-refresh, a `--json` mode, charts, note contents, cost, article and PDF failures, reading compressed Codex sessions, checking vir's MCP registration inside Codex.

## Approach

- **Chosen: call the functions under doctor.** Export the few private ones the page needs, and leave `runDoctor` alone. Its output can't change because its code doesn't.
- **Rejected: make `runDoctor` return its results.** It is a bigger change, it brings the paid call along, and the page would have to parse states out of display text.

## Connections

| State | Meaning | Shown as |
|---|---|---|
| Connected | Set up, and nothing we can check for free is wrong | ✓ |
| Broken | Set up, but it doesn't work | ✗ and a fix |
| Not set up | Never configured, or turned off | – neutral, and how to add it |
| Unknown | The check couldn't run, or there is no evidence yet | ? and the reason |

| Row | Connected | Broken | Not set up | Unknown | Last activity |
|---|---|---|---|---|---|
| Claude Code | folder has `.jsonl` files | configured folder missing | `claudeProjectsDir` unset | folder is empty | newest file time |
| Codex | folder has `.jsonl` files | folder missing, or only `.zst` files | `codexSessionsDir` unset | folder is empty | newest file time |
| MCP in Claude Code | `vir` is registered | can't be detected | `claude` not found, or `vir` not listed | `claude mcp list` failed or timed out | last `mcp` query |
| Provider | a logged call, no failure marker | marker for this provider, CLI missing, or Codex logged out | – | no call logged yet | last logged call |
| Embeddings | provider works and matches the stored vectors | see below | see below | check failed | last query that used embeddings |
| Daemon | running, and a run within 2× the cadence | installed but stopped, or no recent run | not installed | installed, no run yet | last run of any kind |
| Vault | folder exists and is writable | missing or not writable | – | – | newest note's session date |

- **Codex, when unset:** look in the default folder too (`DEFAULT_SOURCE_DIRS`, `cli/initConfig.ts:107`). If it has `.jsonl` files, say "Codex is on this machine; run `vir init` to add it". If it has only `.zst` files, say vir can't read them yet and offer no fix.
- **Embeddings are optional.** With `embeddingProvider: "none"`, or with no provider and no stored vectors, the row says "Not set up: keyword search, a supported mode". It is **broken** when:
  - vectors are stored, or a provider is configured, and no provider answers. This Mac is in that state: 345 embedded notes and Ollama not running.
  - Ollama answers but its test embedding fails.
  - stored vectors come from another model (fix: `vir embed --force`).
- **Provider failure wins over a later success.** The marker comes from the last run, often the daemon, which has its own environment. A query that worked in your shell doesn't clear it. The row shows both times.
- **Daemon:** manual runs write the same log, so the label is "last run", not "last daemon run". An old launchd label that still runs counts as connected, with `vir schedule install` as the fix.
- **"Connected" for MCP means registered.** It doesn't prove the server starts; the last MCP query is the better evidence.

**Fixes:** `vir init` (config, sources, vault), `vir mcp install`, `vir schedule install`, `vir schedule status`, `vir embed --setup`. For the provider, use the existing login advice (`authRemedy`, `diagnostics/preflightFailure.ts:85`), else `vir doctor`, labelled "makes one small model call".

### The connection map

The section opens with a clickable map, not a table. It follows a session's path:

`Claude Code` and `Codex` → `Background runs` → `Provider` → `Vault` → `Embeddings` → `MCP in Claude Code`, plus a second line from `Vault` straight to `MCP` for keyword search, which needs no embeddings.

- **Lines:** solid when both ends are connected, red and dashed when they lead into a broken stop, gray and dashed otherwise.
- **Clicking a stop** shows its state, what vir found, what that means for you, the fix and the last activity. The first broken stop is open at the start, else the first unknown one, else `Claude Code`. Without a config it is `MCP`, which has a fix to show.
- **No JavaScript needed.** Each stop is a `<label>` around a visually hidden radio button, and `:has(#id:checked)` shows its panel. Tried in Chrome under this page's content policy: clicks and arrow keys work and scripts stay blocked. Safari and Firefox are untested.
- **On a phone** the stops stack, with the panel above them so a tap's result stays in view.
- **The table stays,** closed, under "Show all 7 as a table". It carries the same facts for screen readers and printing.
- **The page headline sums it up:** "2 of 7 connections are broken", else "2 of 7 checks couldn't run", else "Everything you set up is connected".

## Where each field comes from

One read-only `StateDb` (`state/db.ts:391`) serves every database field, and is closed at the end. Paths are under `src/`.

| Field | Source |
|---|---|
| Config | `checkConfig`, `diagnostics/doctor.ts:102` (export). It never writes |
| Session files: count, `.zst` count, newest time | **NEW** `transcriptFolder(dir)`, one directory walk, 0.3 s here |
| MCP registration | **NEW** `mcpRegistration()`, split out of `isInstalled`, `mcp/install.ts:98` |
| Last MCP or embedding query, recent queries | `readQueryLog`, `search/queryLog.ts:181` |
| Provider failure | `readPreflightFailure`, `diagnostics/preflightFailure.ts:61` |
| Provider last call | `readCostLog`, `cost/log.ts:33`, newest record for the configured provider |
| CLI present, Codex login | `isClaudeAvailable`, `mcp/install.ts:37`; `codexLoginStatus` and `codexLoginCheck`, `doctor.ts:147`, `:160` |
| Embedding provider and test | `resolveEmbeddingProvider`, `search/provider.ts:46`; `probeEmbedding`, `search/embedder.ts:190` (local Ollama, free) |
| Stored vectors and their model | `getEmbeddings`, `state/db.ts:1491` (session notes only) |
| Daemon | `status`, `daemon/index.ts:120`; `lastPollAt`, `doctor.ts:1026` (export); `classifyDaemonHealth`, `output/json.ts:179` |
| Vault | `checkVaultPath`, `doctor.ts:266` (export) |
| Project decision, sessions, pending | `gatherProjectsReport`, `cli/projects.ts:115`, fed by `listSessionMeta`, `state/db.ts:1023`; `projectDecision`, `pipeline/projects.ts:116`, for projects with notes only |
| Project notes, last note | `getStats().byProject`, `state/db.ts:1365` |
| Pending sessions at risk | **NEW** file times of `pendingPaths`, against `retentionDays` from `resolveSource`, `sources/registry.ts:44` |
| Last run; last session processed | `lastPollAt`; `stats().lastRun`, `state/db.ts:1315` |
| Latest notes | `listDistilled`, `state/db.ts:1256`, sorted by session date like `vir_recent_notes` |
| Failed sessions | `checkDistillFailures`, `doctor.ts:639` (export) |
| Version | `readVirVersion`, `doctor.ts:1007` (export) |

## Projects

Rows from the report and from `getStats()` are joined by name, because 19 of the 34 projects with notes here have no transcripts left.

- **Undecided with waiting sessions** come first: past 30 days, then 23 to 30 days, then the rest. Doctor counts 125 such projects here, so show 15 and put the others under "Show all".
- **Included** next, then a closed group with excluded projects, projects with nothing waiting, and projects that only have notes ("no sessions on disk").
- **At risk** covers undecided sessions only. Included ones wait for the next run, and the daemon row covers that. Codex never deletes sessions, so its sessions are never at risk.
- **The fix is shown once,** as `vir projects include <name>` with a literal placeholder. Folder names are untrusted, so a ready-made command could carry shell code into your terminal.

## Recent activity

- **Last run:** its time, plus "failed" and the reason if the failure marker exists. vir doesn't record successful runs, so the page never claims one. "Last session processed" is a separate line; it also moves for skipped sessions.
- **Latest notes:** 10, with title, category, project and session date, plus a count for the last 7 days.
- **Failures:** doctor's failed-sessions line.
- **Recent queries:** the last 10, with time, source (CLI or MCP), number of hits and the text.

**Query text is shown,** because a list without it is useless, and the same text already sits in `~/.vir/queries.jsonl`. It goes through `scrub` (`pipeline/scrubber.ts:78`) and is cut to 120 characters. With `logQueries: false` the page shows "query log is off" and no old queries.

## Data passed to the renderer

```ts
type ConnectionState = "connected" | "broken" | "not-set-up" | "unknown";
type Section<T> = { ok: true; data: T } | { ok: false; error: string };

interface Connection {
  name: string;
  state: ConnectionState;
  detail: string;
  effect: string;              // what this state means for you; vir's own text
  lastActivity: string | null; // ISO
  fix: string | null;          // vir's own text, never built from user data
}
interface DashboardProject {
  name: string;
  decision: "include" | "exclude" | "undecided";
  notes: number;
  lastNote: string | null;
  sessions: number; // 0 = none on disk
  pending: number;
  atRisk: number;   // pending, 23 to 30 days old
  overdue: number;  // pending, past 30 days
}
interface DashboardData {
  generatedAt: string;
  version: string;
  config: "valid" | "missing" | "invalid";
  connections: Connection[];
  projects: Section<DashboardProject[]>;
  lastRun: { at: string | null; failure: string | null; lastProcessed: string | null };
  notes: Section<{ last7Days: number; latest: Array<{ title: string; category: string; project: string; date: string | null }> }>;
  failures: string | null;
  queries: Section<Array<{ at: string; source: "cli" | "mcp"; hits: number; text: string }>> | "off";
}
```

`Config` is not part of this type, so keys can't reach the renderer.

## Refactor

- **`doctor.ts`:** add `export` to six functions: `checkConfig`, `codexLoginStatus`, `checkVaultPath`, `checkDistillFailures`, `readVirVersion`, `lastPollAt`. Export `authRemedy` too. No logic changes.
- **`mcp/install.ts`:** `mcpRegistration(timeoutMs?)` returns `"registered" | "not-registered" | "unknown"`. `isInstalled()` becomes `=== "registered"`, so doctor sees the same answer. The page passes 15 s; today there is no limit.
- **`cli/projects.ts`:** `gatherProjectsReport(cfg, meta?)`. When `meta` is passed it doesn't open a database. Existing callers don't change.
- **Skip hashing in that report:** `scan({ hash: false })` through `scanner.ts`, the two sources and `scanAll`. Hashing stays the default for `vir run`. Unreadable files must still be skipped, so counts don't move. Doctor and `vir projects` get faster too.
- **`config.ts`:** split the 0600 temp-file-and-rename part of `writeConfigFile` (`:277`) into `writePrivateFile(path, text)`, and use it for both files.

## File, opening, staleness

- **Path:** `~/.vir/ui.html`, overwritten each time. File mode 0600 from the first byte, folder 0700 (`ensureVirDir`). Not in the vault, which may be synced or pushed.
- **Open:** `open` on macOS, `xdg-open` on Linux, started detached with an argument list and no shell. The command always prints the path. If the opener is missing, it says to open the file yourself and still exits 0. Exit 1 only if the file can't be written.
- **`--no-open`** is the only flag, for SSH and scripts.
- **Staleness:** the header shows the local date and time and "Snapshot. Run `vir ui` again to refresh." Relative times ("3 h ago") would go stale on an open tab, so the page prints dates.
- **Known limit:** Ubuntu's snap browsers may refuse files in hidden home folders. Not tested.

## Security

- **Escape every value** as it goes into the HTML. Reuse `escapeXml` (`daemon/launchd.ts:66`, export it); it covers `& < > " '`. Untrusted values go into text only, never into attributes, links or styles.
- **No JavaScript and no embedded JSON,** so there is no script context to escape for. "Show all" uses `<details>`, and the map uses radio buttons and CSS.
- **A content policy backs that up:** `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`. Scripts and external requests stay blocked even if escaping is missed once. System fonts, no links out.
- **Config errors are never copied to the page.** Node's JSON error and zod's enum error both quote the bad value, which can be an API key (I checked both). The page says "config.json isn't valid; run `vir doctor`".
- **Other error text** goes through `scrub` and is cut to 200 characters. `scrub` works on patterns and can miss a secret.
- The footer says the page holds project names and queries, so don't share it.

## When something is missing or fails

- **One check throws:** that row becomes Unknown with a short reason, or that section shows its error. Everything else still renders.
- **No config (fresh install):** a banner says "vir isn't set up yet: run `vir init`". MCP and daemon are still checked; the rest is Unknown. Nothing is created except `~/.vir/` and the page.
- **Invalid config:** the same, with the invalid message.
- **No database:** "No runs yet: run `vir run`". Projects still list, with no notes. The database is not created.
- **Database from an older version:** affected sections show an error and suggest `vir status`, which upgrades it.

## Accessibility and look

- `lang`, a page title, one `h1`, an `h2` per section, real tables with captions and header scopes.
- State is always a word next to the symbol, never color alone. Symbols are hidden from screen readers.
- Light and dark through `prefers-color-scheme`, text contrast at least 4.5:1 in both. The terminal's dim color fails that on dark, so don't copy the palette blindly.
- Readable at 375 px wide; tables scroll inside their own box.

## Tests

The vitest setup already points `HOME` at a temp folder. Probes that start programs or use the network (`claude`, `codex`, `launchctl`, Ollama, the opener) are passed in, as `resolveEmbeddingProvider` does.

- **States:** one table test per connection, covering every cell above, including `.zst`-only Codex and stored vectors with no provider.
- **Map:** each stop has one radio and one panel, exactly one is checked at the start, and each line's style matches the states at its ends.
- **No paid call:** `callLLM` is mocked and never called.
- **Failure:** each probe throws in turn; the page still renders with one Unknown row.
- **Fresh install:** no `vir.db` or `config.json` appears.
- **Escaping:** put `<script>`, quotes and `&` in every string field; none survives raw. The output has no `<script`, `http:` or `https:`.
- **Secrets:** a broken config holding a fake key never puts that key on the page.
- **File:** mode 0600, also when replacing a 0644 file.
- **Unchanged behavior:** `isInstalled` for the registered, missing and failed cases; the project report is equal with and without hashing, including an unreadable file.

By hand: compare `vir doctor` and `vir status` before and after, and look at the page in light, dark and at 375 px, and work the map by mouse and arrow keys in Chrome, Safari and Firefox.

## Steps

1. `pipeline/scanner.ts`, `sources/{types,claudeCode,registry}.ts`, `sources/codex/source.ts`, `cli/projects.ts`: optional hash, optional `meta`, tests.
2. `mcp/install.ts`, `config.ts`: the two splits, tests.
3. `diagnostics/doctor.ts`, `diagnostics/preflightFailure.ts`, `daemon/launchd.ts`: exports only.
4. `dashboard/gather.ts` (new): types, state functions, `gatherDashboard`, tests.
5. `dashboard/render.ts` (new): `renderDashboard(data): string`, pure, tests.
6. `cli/ui.ts` (new) and `cli.ts`: the command, a spinner, `--no-open`.
7. README command table, `docs/architecture/architecture.md`, CHANGELOG. Then build, `typecheck:all`, tests, and the checks by hand.

No new dependency.

## Open questions

1. **Fix compressed Codex sessions first?** Recommended: no. Ship the page with the honest message and fix the reader separately. Node only gained built-in zstd in a later 22 release, and vir supports Node 20, so that fix needs its own decision.
2. **Include the hashing change here?** Recommended: yes. Otherwise the page takes about half a minute to appear on this Mac. It touches the scanner `vir run` uses, so it goes in first, as its own commit.
3. **Is "Broken" right when embeddings exist but Ollama is off?** Recommended: yes. Search quietly falls back to keywords, which is what this page should reveal. Doctor calls the same state "a supported mode".

## Changed while building

Where this list and the text above disagree, this list is right.

- **MCP check:** `claude mcp get vir`, not `claude mcp list`. The list health-checks every server and ran past the 15 s limit on this Mac. It runs alongside the project scan, and doctor and `vir mcp status` use it too.
- **Ollama fix:** `ollama serve` when the stored vectors came from Ollama. `vir embed --setup` installs a different model, which would leave every stored vector unusable.
- **Daemon fix:** always `vir schedule install`. `vir schedule status` doesn't exist, although doctor recommends it.
- **Data:** `Connection` also has `id` and `fixNote`, and notes have `total`. The "what this means for you" text lives in `render.ts`, not in the data.
- **Included projects** show sessions, notes and last note, without "waiting": the report doesn't count their unseen sessions as pending.
- **Without a valid config** the page shows only the setup command and the map.
- **Version** comes from `src/version.ts`, so doctor's private copy stays private.
