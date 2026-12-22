# Galaxies: one cluster per source, joined by projects and a few strong bridges

Approved 2026-12-22. Status: building, v0.43.

**Why.** Saved captures and Muninn notes should read as their own brains, connected to the coding notes but not mixed
into them. Measured on the owner's vault (345 session notes, 106 captures, nomic): with a plain cosine cutoff of 0.6
every capture matches something (27,521 pairs), and one generic note is the closest match for 17 captures. In search,
captures took all of the top 6 in both queries tried.

**What.**
- A *galaxy* is an ingested source (`captures/`, `meetings/`). Everything vir distills itself is the home galaxy.
- Each ingested note file ends with a `Connections` block: its hub (`[[capture]]`, `[[meeting]]`), its project and its
  bridges. The block is only in the file: never in the DB content, a vector or the word
  index. Updating it replaces the block and nothing else, so hand edits survive.
- *Bridges* use double-centred cosine: similarity minus how similar each note is to everything on the other side. One
  bridge per note per pair of galaxies, strength >= 0.10, at most max(3, 10% of the smaller galaxy).
- Bridges are recomputed at the end of `vir run` and by `vir bridges` (free, local). A re-ingest keeps the old ones. A
  note without a vector keeps what it has. A file deleted by hand is not recreated.
- Search: home results first and ranked, in embedding search, exactly as if the other galaxies
  didn't exist (word search shares its word statistics). Guests take at most 40% of the
  slots and 2 per galaxy, and only if they beat the weakest home result they would replace. Empty slots go to guests.
  Filters (type, project, category) apply to guests before they are given places.

**Not doing.** Links between captures, LLM-written links, changes to session notes, writing Obsidian settings.
**Kill criterion.** If fewer than half of the bridges look right to the owner, drop bridges and keep hubs and projects.
