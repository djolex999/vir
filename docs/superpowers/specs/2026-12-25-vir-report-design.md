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
4. **Lessons learned more than once:** accepted `vir connect` rules for this project. Left out when there are none.

## Rules

- **Nothing leaves the computer.** The page has no JavaScript and no network access (same policy as `vir ui`).
- **Known kinds of secrets are removed** and private paths are shortened. The page says it can miss some and should be read before sharing.
- **It never guesses** a cause, a fix or money saved. A person writes the fixes.
- **An error is counted once,** even when a resumed session copied it. Calls the user refused are not errors.
- **A session counts for the project** when it worked inside its main checkout, worktrees under it included. Subagent and headless runs are left out.
- **Works without vir set up.** A missing database or config only leaves out section 4.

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

- **Text is redacted harder than for notes,** once, where it is gathered, so the page and the JSON get the same text. It hides tokens, passwords, long ids, phone and account numbers, temp paths and folders outside the project, and sometimes harmless text.
- **Approval stops and denied calls are two groups without an example,** because the messages quote the command.
- **Each project has its own folder,** `<name>-<id>`, so two projects with the same name can't overwrite each other.
- **It refuses the home folder** and anything above it.
- **A copied session counts once.** Lines are matched by their `uuid`, oldest file first.
- **`vir drift` no longer follows linked folders** in a project without git, where a link to a parent never ended.

Result on 2026-12-25: 9 rows for growthq_us, 10 for pripremi.rs, 3 for muninn. Read one by one, 21 of the 22 are real failures or blocks. One is a line of printed text.
