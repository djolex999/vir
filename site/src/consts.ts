import pkg from "../../package.json" with { type: "json" };

export const SITE_URL = "https://virwiki.dev";
export const NPM_PKG = "@djolex999/vir-cli";
export const GITHUB_URL = "https://github.com/djolex999/vir";
export const NPM_URL = "https://www.npmjs.com/package/@djolex999/vir-cli";
export const PLUGIN_URL = "https://github.com/djolex999/vir-obsidian";
export const KARPATHY_GIST =
  "https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f";
export const KARPATHY_POST = "https://x.com/karpathy/status/2039805659525644595";
export const VERSION: string = pkg.version;

export const INSTALL_CMD = `npm install -g ${NPM_PKG}`;

// Every figure on the page. null = not yet measured; the block that needs it
// is omitted and the build prints the key. See spec §11.
// Measured 2026-12-24 on the author's machine. Run `npm run refresh` to
// regenerate the graph and see which of these drifted. How each was derived:
// Vault size and link count are NOT here: the graph section reads them from
// graph.json, so the sample and the totals cannot disagree.
//   transcriptsSeen    rows in the sessions table of ~/.vir/vir.db. The four
//                      groups below add up to it (asserted in whirlpool.test.ts)
//   transcriptsNoise   skip_reason in (workflow-, agent-, sidechain-transcript)
//   transcriptsLeftOut skip_reason in (project-excluded, project-pending)
//   transcriptsEmpty   everything else without a note: low signal, not kept, failed
//   transcriptsNotes   skipped=0 and note_paths != '[]' (a note was written)
//   notesLive          of those, not pruned, rejected or archived since
//   notesOutlived      of notesLive, the transcript file is gone from disk.
//                      (Until 0.28 the page counted pruned and rejected notes
//                      here too, which is why the figure was higher.)
//   tests              `npx vitest run src` at the repo root on Node 20
//   cost*              one distill call on the Anthropic API, from cost.log
//                      (provider anthropic, stage distill), split by model.
//                      Kie calls are left out: they cost ~28% of list price.
//   subscriptionSessions  distinct sessions distilled through claude-cli
export const NUMBERS = {
  transcriptsSeen: 6765,
  transcriptsNoise: 4880,
  transcriptsLeftOut: 572,
  transcriptsEmpty: 512,
  transcriptsNotes: 801,
  notesLive: 488,
  notesOutlived: 151,
  tests: 1637 as number | null,
  costHaikuMedian: "$0.04" as string | null,
  costHaikuP90: "$0.10" as string | null,
  costSonnetMedian: "$0.35" as string | null,
  costSonnetP90: "$0.72" as string | null,
  subscriptionSessions: 396,
  measuredOn: "December 2026",
};

// The offer on /teams, a demand test: the product isn't built. Both `notes*`
// figures come from one `vir audit --transcript` run on 2026-11-13, counting
// notes still in the vault on 2026-12-24 (ground_verdict in ~/.vir/vir.db).
export const TEAMS = {
  pricePerPerson: 15,
  minPeople: 3,
  maxPeople: 20,
  defaultPeople: 5,
  pilotPlaces: "three",
  answerBy: "January 22",
  email: "djordje@growthq.rs",
  notesChecked: 131,
  notesContradicted: 39,
};

export const fmt = (n: number): string => n.toLocaleString("en-US");

export const MEASURE: string[] = Object.entries(NUMBERS)
  .filter(([, v]) => v === null)
  .map(([k]) => k);

export interface LoopNode {
  id: string;
  label: string;
  blurb: string;
  command: string | null;
}

export const LOOP_NODES: LoopNode[] = [
  {
    id: "sessions",
    label: "Your sessions",
    blurb:
      "Claude Code and Codex already write a transcript of every session to your disk. Claude Code deletes its own after about 30 days.",
    command: null,
  },
  {
    id: "vir",
    label: "vir reads them",
    blurb:
      "It skips subagents, workflow phases and headless runs, rates what each remaining session is worth, and writes up the ones that taught something.",
    command: "vir run",
  },
  {
    id: "vault",
    label: "Your notes",
    blurb:
      "Patterns, gotchas, decisions and tools, as markdown files with links between them. Open them in Obsidian or any editor.",
    command: "vir query \"<question>\"",
  },
  {
    id: "claudemd",
    label: "CLAUDE.md",
    blurb:
      "The best lessons go into your project's CLAUDE.md and AGENTS.md. You see the diff and say yes first.",
    command: "vir sync-claude",
  },
  {
    id: "better",
    label: "The next session",
    blurb:
      "It starts knowing what the last one learned, and can search the rest of your notes while it works. A background job keeps the loop turning.",
    command: "vir schedule install",
  },
];
