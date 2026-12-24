// One command to end number drift. Regenerates the hero graph and prints the
// current measured values for NUMBERS in src/consts.ts, each next to what's
// committed, so a stale figure is visible instead of silent.
//   cd site && node scripts/refresh.mjs
// Nothing is written to consts.ts — the values are a claim on the page and
// deserve a human deciding to change them.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(process.cwd(), "..");
const home = process.env.HOME ?? "";
console.log("→ regenerating the hero graph");
execFileSync(process.execPath, ["scripts/build-graph.mjs"], { stdio: "inherit" });

const db = join(home, ".vir/vir.db");
const q = (sql) => execFileSync("sqlite3", [db, sql], { encoding: "utf8" }).trim();
const seen = Number(q("select count(*) from sessions"));
const withNote = Number(q("select count(*) from sessions where skipped=0 and note_paths!='[]'"));
const noise = Number(
  q("select count(*) from sessions where skipped=1 and skip_reason in ('workflow-transcript','agent-transcript','sidechain-transcript')"),
);
const leftOut = Number(q("select count(*) from sessions where skipped=1 and skip_reason in ('project-excluded','project-pending')"));
const live = q(
  "select path from sessions where skipped=0 and note_paths!='[]' and pruned_at is null and rejected_at is null and archived=0",
)
  .split("\n")
  .filter(Boolean);
const outlived = live.filter((p) => !existsSync(p)).length;

// The CLI targets Node 20 and pins a native better-sqlite3 build to it; the
// site needs Node 22+ for Astro 7. Running the CLI suite under the site's
// runtime fails every DB test with a NODE_MODULE_VERSION mismatch, which is
// an environment fault, not a result. Refuse to report a number rather than
// print a wrong one.
const nodeMajor = Number(process.versions.node.split(".")[0]);
const canCountTests = nodeMajor === 20;
if (canCountTests) console.log(`→ counting CLI tests (node ${process.versions.node})`);
else console.log(`→ skipping CLI tests — node ${nodeMajor}, the CLI needs node 20`);
// vitest prints its summary on stderr, and on a failure the line reads
// "Tests  1 failed | 533 passed (534)" — matching only /(\d+) passed/ would
// silently report a green count for a red suite, which is exactly the kind of
// number this script exists to prevent.
const readTests = (text) => {
  // Anchor on vitest's summary line only — per-file lines like
  // "(2 tests | 1 failed)" appear earlier and would win a loose match.
  const line = text.match(/^\s*Tests\s{2,}(.+)$/m)?.[1] ?? "";
  const failed = Number(line.match(/(\d+) failed/)?.[1] ?? 0);
  const passed = Number(line.match(/(\d+) passed/)?.[1] ?? 0);
  return { passed: passed || null, failed };
};
let tests = null;
let testsFailed = 0;
if (canCountTests) try {
  const r = readTests(execFileSync("npx", ["vitest", "run", "src"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  tests = r.passed;
  testsFailed = r.failed;
} catch (e) {
  const r = readTests(`${e.stdout ?? ""}${e.stderr ?? ""}`);
  tests = r.passed;
  testsFailed = r.failed;
}

// Cost is the one set of figures a skeptic checks. Read from cost.log per
// distill call: `vir cost` sums a session's experiments and mixes providers,
// and Kie's ~28% pricing made the old "per session" median look 25x cheaper.
const calls = readFileSync(join(home, ".vir/cost.log"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .filter((r) => r.stage === "distill");
const api = (model) =>
  calls
    .filter((r) => r.provider === "anthropic" && r.model.includes(model) && typeof r.estimated_cost_usd === "number")
    .map((r) => r.estimated_cost_usd)
    .sort((a, b) => a - b);
const at = (xs, p) => (xs.length > 0 ? xs[Math.floor(p * (xs.length - 1))] : null);
const [haiku, sonnet] = [api("haiku"), api("sonnet")];
const cost = {
  costHaikuMedian: at(haiku, 0.5),
  costHaikuP90: at(haiku, 0.9),
  costSonnetMedian: at(sonnet, 0.5),
  costSonnetP90: at(sonnet, 0.9),
};
const subscription = new Set(calls.filter((r) => r.provider === "claude-cli").map((r) => r.session)).size;

const committed = readFileSync("src/consts.ts", "utf8");
const current = (key) => Number(committed.match(new RegExp(`${key}: (\\d+)`))?.[1] ?? NaN);
const currentCost = (key) => committed.match(new RegExp(`${key}: "\\$([\\d.]+)"`))?.[1];

const rows = [
  ["transcriptsSeen", seen],
  ["transcriptsNoise", noise],
  ["transcriptsLeftOut", leftOut],
  ["transcriptsEmpty", seen - noise - leftOut - withNote],
  ["transcriptsNotes", withNote],
  ["notesLive", live.length],
  ["notesOutlived", outlived],
  ["subscriptionSessions", subscription],
  ...(canCountTests ? [["tests", tests]] : []),
];

console.log("\nsrc/consts.ts — NUMBERS\n");
console.log("  key                 committed     measured");
let drift = 0;
for (const [k, v] of rows) {
  const was = current(k);
  const same = was === v;
  if (!same) drift += 1;
  console.log(
    `  ${k.padEnd(20)}${String(Number.isNaN(was) ? "—" : was).padStart(9)}${String(v ?? "—").padStart(13)}${same ? "" : "   ← update"}`,
  );
}
for (const [k, v] of Object.entries(cost)) {
  // Compare at the precision the page prints: "$0.04" is a correct rendering of 0.036.
  const was = currentCost(k);
  const now = v === null ? "—" : v.toFixed(2);
  const same = was === now;
  if (!same) drift += 1;
  console.log(`  ${k.padEnd(20)}${(was ? `$${was}` : "—").padStart(9)}${`$${now}`.padStart(13)}${same ? "" : "   ← update"}`);
}
if (!canCountTests) {
  console.log(
    `\n  ⚠ tests not counted: node ${nodeMajor} can't load this better-sqlite3 build.\n    Run \`nvm use 20 && npm test\` at the repo root and read the number there.`,
  );
}
if (testsFailed > 0) {
  console.log(
    `\n  ⚠ ${testsFailed} CLI test(s) FAILING. "${tests} passing" is only honest once\n    the suite is green — fix it or stop quoting the number.`,
  );
}
console.log(
  "\n  vault size and link count come from graph.json itself — the hero reads them\n  from there, so they cannot drift from the sample.",
);
console.log(
  drift === 0
    ? "\nEverything matches. Commit the regenerated graph.json if it changed.\n"
    : `\n${drift} value(s) drifted. Edit src/consts.ts, then commit it with graph.json.\n`,
);
