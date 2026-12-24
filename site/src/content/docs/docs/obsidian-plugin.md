---
title: Obsidian plugin
description: vir-obsidian brings the vault into Obsidian's sidebar — search, related notes for the one you have open, review, and a daemon health dot.
---

[vir-obsidian](https://github.com/djolex999/vir-obsidian) is a separate, open-source plugin. The CLI works without it; the plugin makes the vault feel native.

## What it does

- **Status bar** — a health dot for the daemon: healthy, stale, down, or CLI not found. Click it to open settings.
- **Search tab** — opens on your newest vir notes. Type to filter titles instantly, or press Enter to have `vir query` search inside the notes. Filter by type and project. The *Search vault* command opens the same search in a dialog.
- **Related tab** — runs `vir query` against the note you have open and lists what's relevant, captures and meeting notes included.
- **Review tab** — the notes `vir audit` flagged, with Approve and Reject.
- Low-confidence notes are dimmed, not hidden.

## Install

The plugin shells out to the `vir` binary, so install the CLI first.

1. Obsidian → Settings → Community plugins → Browse → search **Vir** (plugin id `vir`). Or install manually from the [releases page](https://github.com/djolex999/vir-obsidian/releases).
2. Enable it. If the status dot says *CLI not found*, set the binary path in the plugin settings (`which vir` prints it).

Desktop only — the plugin needs a shell, which Obsidian mobile doesn't provide.

## How it talks to vir

Three stable JSON contracts: `vir query --json` for results, `vir doctor --json` for health and `vir review --json` for the review queue and its approve, reject and restore actions (Review needs vir 0.23.0 or newer). All are versioned with the CLI; a CLI upgrade never breaks a plugin render without a matching plugin release.
