# vir marketing site

virwiki.dev — the landing page plus `/docs`. Spec: `../docs/superpowers/specs/2026-09-02-website-design.md`.
Conventions that matter live in `../CLAUDE.md` under **Website (`site/`)**.

## Run

Astro 7 needs Node ≥ 22.12 — nvm's default here is 20, so either `nvm use 22` or
prefix with Homebrew's node:

```bash
PATH=/opt/homebrew/bin:$PATH npm run dev
```

`npm run build` · `npm run preview` · `npm test` · `npm run check` · `npm run check:links`

`check:links` runs against `dist/`, so build first. It fails when any internal
href points at a page the build didn't emit — Astro and Starlight treat links as
opaque strings, so a renamed docs page otherwise ships a 404 into our own nav.
CI runs it on every push.

## Where things live

- `src/consts.ts` — every URL and number on the site, each with its derivation in a
  comment. `SITE_URL` is the only place the domain is set. A `null` in `NUMBERS`
  means unmeasured: the block that needs it is omitted and the build prints the key.
- `src/data/notes.ts` — the four sample notes in the Anatomy block, in the exact
  shape `../src/pipeline/writer.ts` emits. **Change both together.**
- `src/pages/teams.astro` — a demand test for a product that isn't built, so the page
  must keep saying so. Price, dates and email are in `TEAMS` in `consts.ts`.
- `src/lib/stats.ts` — build-time npm downloads and GitHub stars. Any failure omits
  the figure; it never fails the build.
- `src/islands/` — the two hydrated components (`Loop`, `NoteTabs`). Preact, not
  React. Everything else is static HTML plus small scripts in its component.
- `src/lib/whirlpool.ts` — geometry of the hero. One dot per transcript, so its
  groups must add up to `transcriptsSeen` (tested). `scripts/og.html` draws the
  same picture for the share card with the counts typed in: change both together.
- `src/lib/motion.ts` — runs every canvas: only on screen, only in a visible tab,
  one still frame when motion is off.
- `src/content/docs/docs/` — the Starlight pages. `changelog.md` is **generated** by
  `scripts/sync-changelog.mjs` on every build; edit `../CHANGELOG.md` instead.
- `src/pages/changelog.xml.ts` — the release RSS feed, parsed from the same file.

## Motion

The base state of everything is the finished, readable page. `html.anim` is set
before first paint only when scripts run and motion is allowed; it hides a `.seq`
block until it scrolls into view and gets `.play`. So no-JS, reduced motion and the
pause button in the nav (`data-motion="off"`) all show complete content. New
animations must follow the same rule.

## Keeping the numbers honest

```bash
npm run refresh
```

Regenerates the vault graph and prints every value in `NUMBERS` next to what's
committed, so a stale figure is visible instead of silent. It writes nothing to
`consts.ts` — those values are claims on a public page and deserve a human
deciding to change them. Cost figures are per distill call on the Anthropic API,
read from `~/.vir/cost.log`. When a number changes, grep the docs pages for the old one.

Note it counts the CLI suite with whatever node is on PATH. The CLI targets node
20 and the site needs 22+, and the suite reports different numbers on each — the
script warns when it ran on the wrong one.

## Regenerating artifacts

**The vault graph** is laid out at build time and committed, because Vercel has no
vault:

```bash
node scripts/build-graph.mjs          # reads the vault from ~/.vir/config.json
```

Topics matching `leak|bypass|attack|inject|exploit|vuln|self-grant|secur` are
excluded from the public sample. Only notes already published under `/vault` keep
their title; every other node is an anonymous dot, because titles of client and
product notes give things away.

**The public vault** at `/vault` is generated from the real vault:

```bash
node scripts/build-vault.mjs      # project "vir" only; security topics excluded
```

Output lands in `src/content/docs/vault/` and is committed — Vercel has no vault.
Rerun it after a distill run that touched the vir project. Only `project: "vir"`
notes are published; nothing from client or product work. **Read the diff before
committing it**: the topic filter only catches security words, and not every note
about vir is meant to be public.

**The OG card** is `scripts/og.html`, screenshotted at 1200×630:

```bash
npm i -D playwright && npx playwright install chromium
node scripts/build-og.mjs
npm un playwright
```

Playwright is deliberately not a dependency — it downloads a browser on postinstall
and Vercel installs devDependencies on every build.

**The root README's images** (`../docs/*.png`) are drawn by
`scripts/build-readme-images.mjs`; see `../CONTRIBUTING.md`.

## Deploy

Vercel project, root directory `site/`, framework preset Astro, static output. No
adapter. Analytics is Vercel Web Analytics via the inline script in `Base.astro`
(404s locally — that's expected).
