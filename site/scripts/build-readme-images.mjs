// Draws the still images in the root README, from the author's real data:
//   docs/graph.png        every note in the vault, coloured by where it came from
//   docs/transcripts.png  what became of each transcript (NUMBERS in src/consts.ts)
//   docs/vir-ui.png       the connection map of the page `vir ui` last wrote
//
//   vir ui --no-open && node scripts/build-readme-images.mjs
//
// Needs Google Chrome (or CHROME=/path/to/chrome) and Node 22.18+.
//
// Privacy: the graph has no titles, only dots, and the vir ui page is cut off
// after the connection map, before the first project name.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY } from "d3-force";
import { NUMBERS, fmt } from "../src/consts.ts";
import { makeDots, radius, TWIST } from "../src/lib/whirlpool.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DOCS = fileURLToPath(new URL("../../docs/", import.meta.url));
const FONT = new URL("../node_modules/@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2", import.meta.url).href;
const tmp = mkdtempSync(join(tmpdir(), "vir-readme-"));

function shoot(name, html, width, height, scale = 1.5) {
  const page = join(tmp, `${name}.html`);
  writeFileSync(page, html);
  execFileSync(CHROME, [
    "--headless=new", "--hide-scrollbars", `--force-device-scale-factor=${scale}`, "--virtual-time-budget=2000",
    "--allow-file-access-from-files", `--user-data-dir=${join(tmp, "profile")}`,
    `--window-size=${width},${height}`, `--screenshot=${join(DOCS, `${name}.png`)}`, pathToFileURL(page).href,
  ], { stdio: "ignore", timeout: 60_000 });
  console.log(`docs/${name}.png`);
}

const page = (width, height, body) => `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Inter; src: url("${FONT}") format("woff2"); font-weight: 100 900; }
* { margin: 0; box-sizing: border-box; }
body { width: ${width}px; height: ${height}px; overflow: hidden; background: #0f0f14; color: #e8e8f0; font: 17px/1.4 Inter, system-ui, sans-serif; }
</style>${body}`;

// ── the vault ────────────────────────────────────────────────────────────────
// Distinguishable from each other with any colour vision, on this background.
const SOURCES = [
  { name: "Your sessions", color: "#9887ef", dirs: ["patterns", "gotchas", "decisions", "tools"] },
  { name: "Saved links", color: "#e76624", dirs: ["captures"] },
  { name: "Meeting notes", color: "#00a888", dirs: ["meetings"] },
];
const HUB = "#e8e8f0";

function graph() {
  const root = join(JSON.parse(readFileSync(join(homedir(), ".vir/config.json"), "utf8")).vaultPath, "vir");
  const nodes = new Map(); // link target -> node
  const raw = [];
  const hubs = new Set(["capture", "meeting"]);
  for (const [source, { dirs }] of SOURCES.entries())
    for (const dir of dirs)
      for (const f of readdirSync(join(root, dir)).filter((f) => f.endsWith(".md"))) {
        const id = basename(f, ".md");
        nodes.set(id, { id, source, d: 0 });
        const text = readFileSync(join(root, dir, f), "utf8");
        const project = text.match(/^Project: \[\[([^\]|#]+)/m)?.[1];
        if (project) hubs.add(project);
        for (const m of text.matchAll(/\[\[([^\]|#]+)/g)) raw.push([id, m[1].trim()]);
      }
  // Projects and the two source pages are the hubs. The four category pages
  // are left out: everything links to them, which hides the clusters.
  const links = new Map();
  for (const [a, b] of raw) {
    if (a === b) continue;
    if (!nodes.has(b)) {
      if (!hubs.has(b)) continue;
      nodes.set(b, { id: b, hub: true, d: 0 });
    }
    links.set([a, b].sort().join("|"), { source: a, target: b });
  }
  for (const l of links.values()) { nodes.get(l.source).d++; nodes.get(l.target).d++; }

  const W = 1200, H = 760, TOP = 24, BOTTOM = 76;
  const all = [...nodes.values()];
  const edges = [...links.values()];
  const r = (n) => (n.hub ? 4 + Math.min(Math.sqrt(n.d), 11) * 0.8 : 2.6 + Math.min(n.d, 24) * 0.12);
  const sim = forceSimulation(all)
    .force("link", forceLink(edges).id((n) => n.id).distance(34).strength(0.12))
    .force("charge", forceManyBody().strength(-46).distanceMax(420))
    .force("x", forceX().strength(0.045))
    .force("y", forceY().strength(0.085))
    .force("collide", forceCollide((n) => r(n) + 2))
    .stop();
  sim.tick(500);
  const xs = all.map((n) => n.x), ys = all.map((n) => n.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const s = Math.min((W - 60) / (x1 - x0), (H - TOP - BOTTOM) / (y1 - y0));
  const px = (n) => (W / 2 + (n.x - (x0 + x1) / 2) * s).toFixed(1);
  const py = (n) => (TOP + (H - TOP - BOTTOM) / 2 + (n.y - (y0 + y1) / 2) * s).toFixed(1);
  const lines = edges.map((l) => `<line x1="${px(l.source)}" y1="${py(l.source)}" x2="${px(l.target)}" y2="${py(l.target)}"/>`).join("");
  const dots = all
    .sort((a, b) => Number(!!a.hub) - Number(!!b.hub))
    .map((n) => `<circle cx="${px(n)}" cy="${py(n)}" r="${r(n).toFixed(1)}" fill="${n.hub ? HUB : SOURCES[n.source].color}"/>`).join("");
  const key = [...SOURCES, { name: "Projects and sources", color: HUB }]
    .map((k) => `<span><i style="background:${k.color}"></i>${k.name}</span>`).join("");
  console.log(`graph: ${all.length} nodes, ${edges.length} links`);
  shoot("graph", page(W, H, `<style>
svg { position: absolute; inset: 0; } line { stroke: #a3a1b0; stroke-opacity: .13; stroke-width: .8; } circle { stroke: #0f0f14; stroke-width: 1; }
.key { position: absolute; left: 0; right: 0; bottom: 24px; display: flex; justify-content: center; gap: 34px; color: #a3a1b0; }
.key span { display: flex; align-items: center; gap: 10px; } i { width: 12px; height: 12px; border-radius: 50%; }
</style><svg width="${W}" height="${H}">${lines}${dots}</svg><div class="key">${key}</div>`), W, H);
}

// ── the transcripts ──────────────────────────────────────────────────────────
function transcripts() {
  const W = 1200, H = 600, R = 268, CX = 300, CY = 296;
  const counts = { noise: NUMBERS.transcriptsNoise, left: NUMBERS.transcriptsLeftOut, empty: NUMBERS.transcriptsEmpty, notes: NUMBERS.transcriptsNotes };
  const look = {
    noise: ["#57546a", "Subagents, workflow phases, headless runs", "Skipped by default"],
    left: ["#8a879c", "From projects I left out", "Not read by any model"],
    empty: ["#c9c7d3", "Gave no note", "Too little in them, or the run failed"],
    notes: ["#9887ef", "Became notes", "Patterns, gotchas, decisions, tools"],
  };
  const dots = makeDots(counts).map((d) => {
    const r = radius(d.group, d.u);
    const t = d.a + TWIST * Math.log(r);
    return `<circle cx="${(CX + Math.cos(t) * r * R).toFixed(1)}" cy="${(CY + Math.sin(t) * r * R).toFixed(1)}" r="${d.group === "notes" ? 2.3 : 1.25}" fill="${look[d.group][0]}"/>`;
  }).join("");
  const rows = Object.entries(look).map(([g, [color, name, sub]]) =>
    `<li class="${g}"><i style="background:${color}"></i><b>${fmt(counts[g])}</b><span>${name}<small>${sub}</small></span></li>`).join("");
  shoot("transcripts", page(W, H, `<style>
svg { position: absolute; inset: 0; }
.text { position: absolute; left: 640px; top: 0; bottom: 0; right: 40px; display: flex; flex-direction: column; justify-content: center; }
h1 { font-size: 34px; line-height: 1.15; letter-spacing: -.03em; } p { color: #a3a1b0; margin: 10px 0 26px; }
ul { list-style: none; padding: 0; display: grid; gap: 18px; } li { display: grid; grid-template-columns: 14px 84px 1fr; gap: 14px; align-items: baseline; }
i { width: 12px; height: 12px; border-radius: 50%; } b { font-size: 26px; line-height: 1; letter-spacing: -.02em; text-align: right; } small { display: block; font-size: 15px; color: #a3a1b0; }
</style><svg width="${W}" height="${H}">${dots}</svg><div class="text"><h1>${fmt(NUMBERS.transcriptsSeen)} transcripts,<br>${fmt(counts.notes)} notes</h1><p>One dot is one transcript on my machine.</p><ul>${rows}</ul></div>`), W, H);
}

// ── vir ui ───────────────────────────────────────────────────────────────────
function virUi() {
  const html = readFileSync(join(homedir(), ".vir/ui.html"), "utf8");
  const start = html.indexOf('class="connections"');
  const end = html.indexOf("<details>", start);
  if (start < 0 || end < 0) throw new Error("vir ui: connection map not found, the page's markup changed");
  const cut = `${html.slice(0, end)}</section></main></body></html>`.replaceAll("(prefers-color-scheme: dark)", "all");
  shoot("vir-ui", cut, 1160, 724, 2);
}

try {
  graph();
  transcripts();
  virUi();
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
