# `vir report` design

Status: **approved 2026-12-25.** Code checked at `9f6739a`.

**The ask:** one page that shows a team what its coding agents keep running into in a project, with numbers that can be compared a month later.

**The answer:** `vir report [path]` reads the project's Claude Code sessions on this computer and writes one local HTML page plus a JSON file with the same numbers. No model call, no account, no `vir init`.

## Why errors lead the page

Measured on the owner's machine: `vir connect` had found one recurring rule across the whole vault. Counting failed tool calls across three projects' transcripts found 10 to 22 errors per project that came back in three or more sessions, in under a minute and for free. Examples: a missing PDF tool, a setting the repo doesn't allow, the wrong Node version.

## What the page shows

1. **Errors that keep coming back:** up to 10, each seen in at least 3 sessions. Sessions, times, last seen, one example.
2. **Loaded at the start of every session:** instruction files with their size and a rough token count.
3. **Instructions that no longer match the code:** what `vir drift` finds.

## Rules

- **Nothing leaves the computer.** The page has no JavaScript and no network access (same policy as `vir ui`).
- **Private details don't reach the page or the JSON:** names, values, paths, addresses and keys. It still says to read it before sharing.
- **It never guesses** a cause, a fix or money saved. A person writes the fixes.
- **An error is counted once,** even when a resumed session copied it. Calls the user refused are not errors.
- **A session counts for the project** when it worked inside its main checkout, worktrees under it included. Subagent and headless runs are left out.
- **Works without vir set up.** Without a config it reads Claude Code's default folder.

## Approaches

- **Chosen: a new free command.** Works on a computer that has never run vir.
- **Rejected: more sections in `vir ui`.** That page is about vir's own setup and holds private names and queries.
- **Rejected: a report written by a model.** It would send client sessions out and could invent causes.

## Not in this version

Codex sessions, comparing two reports, a date filter, fixes on the page, worktrees kept outside the project folder.

## Done when

- On growthq_us, pripremi.rs and muninn, at least 8 of every 10 errors shown are real, recurring problems, judged by reading them. Fewer than 10 shown is fine.
- It finishes in under a minute on each.
- It works with an empty home folder.

## Changed while building

- **An old checkout is flagged.** Three of the owner's four projects were 73 to 633 commits behind, so their instruction files weren't the ones the team uses. The page compares with the last fetch and says so. It never fetches by itself.
- **The Claude app's own tools are left out** (session, panel, terminal and screen control), but its pull request tools stay.
- **The headline counts every recurring error,** while the table shows the top 10.
- **What loads at the start follows Claude Code's docs** as read on 2026-12-25. A managed policy file isn't counted yet.

- **Details are hidden by default.** Removing known kinds of secrets kept missing some in two reviews. Now text comes out only as a known safe message (`command not found: pdftoppm`) or as words from a fixed list, with "…" for the rest. It happens where data is gathered, so the page and the JSON get the same text. `src/report/describe.ts` holds the list.
- **Lessons were dropped (section 4).** They matched on the folder's name, so two projects called `api` shared them, and a new client has none.
- **Files outside the project aren't named,** connected tools are shown without their server's name, and the branch isn't shown.
- **"No such file" is left out,** except for `node_modules`. It is how an agent looks around.
- **Approval stops and denied calls are two groups without an example,** because the messages quote the command.
- **Each project has its own folder,** `<name>-<id>`, so two projects with the same name can't overwrite each other.
- **It refuses the home folder,** a project whose git folder is the home folder, and a plain folder that holds other projects. A separate git project inside this one isn't counted.
- **A copied session counts once.** Lines are matched by their `uuid`, oldest file first.
- **`vir drift` no longer follows linked folders** in a project without git, where a link to a parent never ended.

Result on 2026-12-25: the top 10 of 11 rows for growthq_us and for pripremi.rs, 3 for muninn, each in under 5 seconds. Read one by one, all 23 are real failures or blocks.

## Accepted trade-offs

- Some rows are vague on purpose. The full message is in the session on the client's own computer.
- A missing command or package is named only when it is well known or the project declares it. Others show as "…".
- Sessions in a subfolder that was deleted aren't counted, because it can't be checked. Deleted worktrees are.
- A third privacy review wasn't done.
