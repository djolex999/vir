import { escapeXml as e } from "../daemon/launchd.js";
import type {
  Connection,
  ConnectionId,
  ConnectionState,
  DashboardData,
  DashboardProject,
} from "./gather.js";

// One static page: no JavaScript, no network. The map works through radio
// buttons and :has(). Every value from outside goes through e(), as text only,
// never into an attribute or a style.

const NAMES: Record<ConnectionId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  runs: "Background runs",
  provider: "Provider",
  vault: "Vault",
  embeddings: "Embeddings",
  mcp: "MCP in Claude Code",
};
const IDS = Object.keys(NAMES) as ConnectionId[];

const STATES: Record<ConnectionState, { mark: string; word: string; rank: number }> = {
  broken: { mark: "✗", word: "Broken", rank: 0 },
  unknown: { mark: "?", word: "Unknown", rank: 1 },
  "not-set-up": { mark: "–", word: "Not set up", rank: 2 },
  connected: { mark: "✓", word: "Connected", rank: 3 },
};

// What a state means for the user.
const EFFECTS: Record<ConnectionId, Record<ConnectionState, string>> = {
  claude: {
    connected: "Your Claude Code sessions are where notes come from.",
    broken: "New Claude Code sessions don’t become notes.",
    "not-set-up": "Work you do in Claude Code doesn’t become notes.",
    unknown: "Notes start once there are sessions to read.",
  },
  codex: {
    connected: "Your Codex sessions become notes too.",
    broken: "New Codex sessions don’t become notes.",
    "not-set-up": "Work you do in Codex doesn’t become notes.",
    unknown: "Notes start once there are sessions to read.",
  },
  runs: {
    connected: "New sessions are picked up without you starting anything.",
    broken: "New sessions wait until you run vir yourself.",
    "not-set-up": "New sessions wait until you run vir yourself.",
    unknown: "New sessions are picked up once the first run happens.",
  },
  provider: {
    connected: "It turns your sessions into notes.",
    broken: "New sessions wait until a run gets through. The notes you have are fine.",
    "not-set-up": "Sessions can’t become notes without it.",
    unknown: "It turns your sessions into notes.",
  },
  vault: {
    connected: "Your notes are plain markdown files that you own.",
    broken: "New notes have nowhere to go.",
    "not-set-up": "New notes have nowhere to go.",
    unknown: "This is where your notes are kept.",
  },
  embeddings: {
    connected: "Search finds notes by meaning, not only by matching words.",
    broken: "Search still works, but only by matching words.",
    "not-set-up": "Search finds notes by matching words.",
    unknown: "Search may be matching words only.",
  },
  mcp: {
    connected: "Claude Code can look up your notes while it works.",
    broken: "Claude Code can’t look up your notes.",
    "not-set-up": "Claude Code can’t look up your notes.",
    unknown: "Claude Code may not be able to look up your notes.",
  },
};

const UNDECIDED_SHOWN = 15;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number): string => String(n).padStart(2, "0");

// Local time. Dates, not "3 h ago": the page may stay open for days.
export function day(iso: string | null, none = "none yet"): string {
  if (iso === null) return none;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
function when(iso: string | null, none?: string): string {
  const date = day(iso, none);
  if (iso === null || date === "unknown") return date;
  const d = new Date(iso);
  return `${date}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Escaped text, with vir's own `command` spans as code.
export const prose = (s: string): string =>
  e(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/(\w)&apos;(\w)/g, "$1’$2");
export const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

const num = (n: number): string => (n === 0 ? '<span class="muted">0</span>' : String(n));

const state = (s: ConnectionState): string =>
  `<span class="state ${s}"><span aria-hidden="true">${STATES[s].mark}</span> ${STATES[s].word}</span>`;

export interface Column {
  label: string;
  number?: boolean;
}
export function table(caption: string, cols: Column[], rows: string[][]): string {
  const cls = (i: number): string => (cols[i]?.number ? ' class="n"' : "");
  const head = cols.map((c, i) => `<th scope="col"${cls(i)}>${c.label}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((cell, i) => (i === 0 ? `<th scope="row">${cell}</th>` : `<td${cls(i)}>${cell}</td>`)).join("")}</tr>`)
    .join("\n");
  return `<div class="scroll" tabindex="0" role="group" aria-label="${caption}"><table><caption>${caption}</caption><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function fixLine(c: Connection): string {
  if (c.fix === null) return "";
  const lead = c.state === "not-set-up" ? "Set up with" : "Fix with";
  const note = c.fixNote === null ? "" : ` <span class="muted">${e(c.fixNote)}</span>`;
  return `<p class="fix"><span class="muted">${lead}</span> <code>${e(c.fix)}</code>${note}</p>`;
}

// ── connection map ───────────────────────────────────────────────────────────
type Edge = readonly [ConnectionId, ConnectionId];

// Where each line runs, in px: across on a wide window, stacked on a narrow one.
const WIDE: Array<{ edge: Edge; d: string; head: string }> = [
  { edge: ["codex", "runs"], d: "M130 182H156V128H176", head: "M174 124l8 4-8 4z" },
  { edge: ["claude", "runs"], d: "M130 74H156V128H176", head: "M174 124l8 4-8 4z" },
  { edge: ["runs", "provider"], d: "M312 128H358", head: "M356 124l8 4-8 4z" },
  { edge: ["provider", "vault"], d: "M494 128H540", head: "M538 124l8 4-8 4z" },
  { edge: ["vault", "embeddings"], d: "M676 128H722", head: "M720 124l8 4-8 4z" },
  { edge: ["embeddings", "mcp"], d: "M858 128H904", head: "M902 124l8 4-8 4z" },
  { edge: ["vault", "mcp"], d: "M611 170V210H975V176", head: "M971 178l4-8 4 8z" },
];
const STACKED: typeof WIDE = [
  { edge: ["claude", "runs"], d: "M65 72V106", head: "M61 104l4 8 4-8z" },
  { edge: ["codex", "runs"], d: "M205 72V106", head: "M201 104l4 8 4-8z" },
  { edge: ["runs", "provider"], d: "M135 168V202", head: "M131 200l4 8 4-8z" },
  { edge: ["provider", "vault"], d: "M135 264V298", head: "M131 296l4 8 4-8z" },
  { edge: ["vault", "embeddings"], d: "M135 360V394", head: "M131 392l4 8 4-8z" },
  { edge: ["embeddings", "mcp"], d: "M135 456V490", head: "M131 488l4 8 4-8z" },
  { edge: ["vault", "mcp"], d: "M270 332H300V524H276", head: "M278 520l-8 4 8 4z" },
];

function mapSection(connections: Connection[], hasConfig: boolean): string {
  const byId = new Map(connections.map((c) => [c.id, c]));
  const stateOf = (id: ConnectionId): ConnectionState => byId.get(id)?.state ?? "unknown";
  const kind = ([from, to]: Edge): string =>
    stateOf(to) === "broken" ? "bad" : stateOf(from) === "connected" && stateOf(to) === "connected" ? "live" : "off";
  const drawing = (cls: string, w: number, h: number, routes: typeof WIDE): string =>
    `<svg class="${cls}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${routes
      // Live lines last: they stay on top where two share a stretch.
      .toSorted((a, b) => Number(kind(a.edge) === "live") - Number(kind(b.edge) === "live"))
      .map((r) => `<g class="line ${kind(r.edge)}" data-edge="${r.edge.join("-")}"><path d="${r.d}"/><path class="head" d="${r.head}"/></g>`)
      .join("")}</svg>`;

  const open = !hasConfig
    ? "mcp"
    : (connections.find((c) => c.state === "broken") ?? connections.find((c) => c.state === "unknown"))?.id ?? "claude";
  const stops = connections
    .map(
      (c) =>
        `<label class="stop at-${c.id} ${c.state}"><input type="radio" name="stop" id="stop-${c.id}"${c.id === open ? " checked" : ""}><span>${NAMES[c.id]}</span> ${state(c.state)}</label>`,
    )
    .join("\n");
  const panels = connections
    .map(
      (c) => `<div class="panel" id="panel-${c.id}">
<div class="who"><h3>${NAMES[c.id]}</h3>${state(c.state)}</div>
<div class="what"><p>${prose(c.detail)} ${EFFECTS[c.id][c.state]}</p>${fixLine(c)}<p class="muted small">Last activity: ${when(c.lastActivity)}</p></div>
</div>`,
    )
    .join("\n");
  const rows = connections
    .toSorted((a, b) => STATES[a.state].rank - STATES[b.state].rank)
    .map((c) => [NAMES[c.id], state(c.state), `${prose(c.detail)}${fixLine(c)}`, when(c.lastActivity)]);

  return `<section class="connections">
<div class="title"><h2>Connections</h2><p class="muted small">Pick a stop to see what vir found. A dashed line means nothing is confirmed to get through.</p></div>
<div class="map-and-panel">
<fieldset class="map"><legend class="hidden">Connection map</legend>
<span class="col c1" aria-hidden="true">Your sessions</span><span class="col c2" aria-hidden="true">Turned into notes</span><span class="col c3" aria-hidden="true">Kept</span><span class="col c4" aria-hidden="true">Searched</span><span class="col c5" aria-hidden="true">Keyword search</span>
${drawing("wide", 1040, 242, WIDE)}
${drawing("stacked", 320, 552, STACKED)}
${stops}
</fieldset>
<div class="panels" aria-live="polite">
${panels}
</div>
</div>
<details><summary>Show all ${connections.length} as a table</summary>
${table("All connections", [{ label: "Connection" }, { label: "State" }, { label: "What vir found" }, { label: "Last activity" }], rows)}
</details>
</section>`;
}

// ── projects and recent activity ─────────────────────────────────────────────
export const section = (title: string, note: string, body: string): string =>
  `<section class="split"><div><h2>${title}</h2>${note === "" ? "" : `<p class="muted small">${note}</p>`}</div><div class="body">\n${body}\n</div></section>`;

function projectsSection(projects: DashboardData["projects"]): string {
  if (!projects.ok) return section("Projects", "", `<p>${prose(projects.error)}</p>`);
  const waiting = projects.data
    .filter((p) => p.decision === "undecided" && p.pending > 0)
    .sort((a, b) => b.overdue - a.overdue || b.atRisk - a.atRisk || b.pending - a.pending || a.name.localeCompare(b.name));
  const byNotes = (a: DashboardProject, b: DashboardProject): number => b.notes - a.notes || a.name.localeCompare(b.name);
  const included = projects.data.filter((p) => p.decision === "include").sort(byNotes);
  const rest = projects.data
    .filter((p) => p.decision !== "include" && !waiting.includes(p))
    .sort((a, b) => a.decision.localeCompare(b.decision) || byNotes(a, b));

  const waitingTable = (caption: string, rows: DashboardProject[]): string =>
    table(
      caption,
      [{ label: "Project" }, { label: "Past 30 days", number: true }, { label: "23 to 30 days", number: true }, { label: "Newer", number: true }, { label: "All waiting", number: true }],
      rows.map((p) => [
        e(p.name),
        p.overdue > 0 ? `<strong class="late">${p.overdue}</strong>` : num(0),
        num(p.atRisk),
        num(p.pending - p.overdue - p.atRisk),
        String(p.pending),
      ]),
    );
  const sum = (rows: DashboardProject[]): number => rows.reduce((n, p) => n + p.pending, 0);

  const parts: string[] = [];
  if (waiting.length > 0) {
    const more = waiting.slice(UNDECIDED_SHOWN);
    parts.push(
      `<div><p>Claude Code may delete transcripts after about 30 days. Include a project to turn its sessions into notes, or exclude it to clear it from this list.</p>
<p class="commands"><code>vir projects include &lt;name&gt;</code> <code>vir projects exclude &lt;name&gt;</code></p></div>`,
      `<div>${waitingTable("Undecided, with sessions waiting", waiting.slice(0, UNDECIDED_SHOWN))}${
        more.length === 0
          ? ""
          : `<details><summary>Show the other ${plural(more.length, "undecided project")} (${plural(sum(more), "session")})</summary>${waitingTable("More undecided projects", more)}</details>`
      }</div>`,
    );
  }
  const onDisk = (p: DashboardProject): string => (p.sessions === 0 ? '<span class="muted">none on disk</span>' : String(p.sessions));
  if (included.length > 0) {
    parts.push(
      table(
        "Included",
        [{ label: "Project" }, { label: "Sessions", number: true }, { label: "Notes", number: true }, { label: "Last note", number: true }],
        included.map((p) => [e(p.name), onDisk(p), num(p.notes), day(p.lastNote)]),
      ),
    );
  }
  if (rest.length > 0) {
    parts.push(
      `<details><summary>Show excluded projects and those with nothing waiting (${rest.length})</summary>${table(
        "Everything else",
        [{ label: "Project" }, { label: "Decision" }, { label: "Sessions", number: true }, { label: "Notes", number: true }, { label: "Last note", number: true }],
        rest.map((p) => [e(p.name), p.decision === "exclude" ? "Excluded" : "Undecided", onDisk(p), num(p.notes), day(p.lastNote)]),
      )}</details>`,
    );
  }
  if (parts.length === 0) parts.push("<p>No projects found yet.</p>");
  const note =
    waiting.length === 0 ? "" : `${plural(sum(waiting), "session")} in ${plural(waiting.length, "project")} ${sum(waiting) === 1 ? "is" : "are"} waiting for your decision.`;
  return section("Projects", note, parts.join("\n"));
}

function recentSection(d: DashboardData): string {
  const fact = (label: string, value: string): string => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const failed = d.lastRun.failure === null ? "" : `. <strong>Failed:</strong> ${prose(d.lastRun.failure)}`;
  const facts = [
    fact("Last run", `${when(d.lastRun.at)}${failed}`),
    fact("Last session processed", when(d.lastRun.lastProcessed)),
    ...(d.failures === null ? [] : [fact("Failed sessions", prose(d.failures))]),
  ];

  const notes = !d.notes.ok
    ? `<div><h3>Latest notes</h3><p>${prose(d.notes.error)}</p></div>`
    : d.notes.data.total === 0
      ? `<div><h3>Latest notes</h3><p>No notes yet. <code>vir run</code> makes them from your sessions.</p></div>`
      : table(
          "Latest notes",
          [{ label: "Note" }, { label: "Category" }, { label: "Project" }, { label: "Session", number: true }],
          d.notes.data.latest.map((n) => [e(n.title), e(n.category), e(n.project), day(n.date, "unknown")]),
        );

  const q = d.queries;
  const queries =
    q !== "off" && q.ok && q.data.length > 0
      ? table(
          "Recent queries",
          [{ label: "Query" }, { label: "From" }, { label: "Hits", number: true }, { label: "Asked", number: true }],
          q.data.map((r) => [`<span class="plain">${e(r.text)}</span>`, r.source === "mcp" ? "MCP" : "CLI", num(r.hits), when(r.at)]),
        )
      : `<div><h3>Recent queries</h3><p>${
          q === "off" ? "The query log is off, so there is nothing to show." : q.ok ? "No queries yet." : prose(q.error)
        }</p></div>`;
  const week = d.notes.ok && d.notes.data.total > 0 ? `${plural(d.notes.data.last7Days, "note")} from the last 7 days.` : "";
  return section("Recent activity", week, `<dl>${facts.join("")}</dl>\n${notes}\n${queries}`);
}

function headline(d: DashboardData): { title: string; lead: string } {
  if (d.config === "missing") {
    return { title: "vir isn’t set up yet", lead: "Setup asks where your sessions live, which provider to use and where to keep notes. Start with <code>vir init</code>" };
  }
  if (d.config === "invalid") {
    return { title: "vir’s config isn’t valid", lead: "Most checks need it. To see what is wrong, run <code>vir doctor</code>" };
  }
  const total = d.connections.length;
  const of = (s: ConnectionState): number => d.connections.filter((c) => c.state === s).length;
  const [broken, unknown] = [of("broken"), of("unknown")];
  const late = d.projects.ok ? d.projects.data.reduce((n, p) => n + p.overdue, 0) : 0;
  const lead = late === 0 ? "" : `${plural(late, "undecided session")} ${late === 1 ? "is" : "are"} past 30 days and may be deleted.`;
  if (broken > 0) return { title: `${broken} of ${total} connections ${broken === 1 ? "is" : "are"} broken`, lead };
  if (unknown > 0) return { title: `${unknown} of ${total} checks ${unknown === 1 ? "has" : "have"} no answer yet`, lead };
  return { title: "Everything you set up is connected", lead };
}

const LIGHT = "--paper:#faf9f7;--soft:#f2f0ec;--card:#fff;--ink:#141317;--muted:#5c5a63;--rule:#e3e0da;--accent:#6252e0;--ok:#17694a;--bad:#a3202f;--on-bad:#fff";
const DARK = "--paper:#0f0f14;--soft:#1b1b23;--card:#16161d;--ink:#e8e8f0;--muted:#a3a1b0;--rule:#2c2c37;--accent:#a79dff;--ok:#6fdcb0;--bad:#ff9aa5;--on-bad:#0f0f14";
export const CSS = `
:root{color-scheme:light dark;${LIGHT}}
@media (prefers-color-scheme: dark){:root{${DARK}}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1120px;margin:0 auto;padding:28px 20px 40px;display:flex;flex-direction:column;gap:40px}
h1,h2,h3,p,dl,dd{margin:0}
h1{font-size:30px;line-height:1.12;letter-spacing:-.02em;text-wrap:balance}
h2{font-size:20px;line-height:1.3}h3{font-size:18px;line-height:1.3}
p{max-width:72ch;text-wrap:pretty}
code{font:.92em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:all;overflow-wrap:anywhere}
.muted{color:var(--muted)}.small{font-size:14px}.plain{font-weight:400}.late{color:var(--bad)}
.hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 32px;font-size:14px;margin-bottom:24px}
.brand{display:flex;align-items:center;gap:8px;font-weight:600}.brand svg{fill:none;stroke:var(--accent);stroke-width:1.5}
.lead{font-size:18px;color:var(--muted);margin-top:10px}.lead code{color:var(--ink);background:var(--soft);border-radius:4px;padding:3px 8px}
section{border-top:1px solid var(--ink);padding-top:20px}
.title{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;margin-bottom:24px}
.split{display:flex;flex-wrap:wrap;gap:20px 40px}.split>div:first-child{flex:1 1 170px;display:flex;flex-direction:column;gap:6px}.split>.body{flex:999 1 min(620px,100%);min-width:0;display:flex;flex-direction:column;gap:32px}
.state{display:inline-flex;gap:6px;font-size:14px;font-weight:600;white-space:nowrap}
.state.connected{color:var(--ok)}.state.not-set-up{color:var(--muted)}
.state.broken{background:var(--bad);color:var(--on-bad);border-radius:4px;padding:1px 8px}
.state.unknown{border:1px dashed var(--muted);border-radius:4px;padding:0 7px}
.map-and-panel{display:flex;flex-direction:column-reverse;gap:24px}
.map{position:relative;width:320px;height:552px;border:0;margin:0;padding:0;min-width:0}
.map svg{position:absolute;inset:0}.wide,.col{display:none}
.line{fill:none;stroke:var(--muted);stroke-width:2;stroke-dasharray:5 6}.line .head{fill:var(--muted);stroke:none}
.line.live{stroke:var(--ink);stroke-dasharray:none}.line.live .head{fill:var(--ink)}
.line.bad{stroke:var(--bad)}.line.bad .head{fill:var(--bad)}
.stop{position:absolute;left:0;width:270px;height:56px;padding:8px 10px;display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:15px;line-height:20px;font-weight:600;background:var(--card);border:1px solid var(--muted);border-radius:8px;cursor:pointer}
.stop:hover{background:var(--soft)}.stop.broken{border:2px solid var(--bad)}.stop.unknown,.stop.not-set-up{border-style:dashed}
.stop input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.stop:has(:checked){box-shadow:0 0 0 3px var(--accent)}.stop:has(:focus-visible){outline:2px solid var(--ink);outline-offset:5px}
.at-claude,.at-codex{width:130px;height:72px;flex-direction:column;align-items:flex-start;justify-content:center}.at-codex{left:140px}
.at-runs{top:112px}.at-provider{top:208px}.at-vault{top:304px}.at-embeddings{top:400px}.at-mcp{top:496px}
.panels{background:var(--soft);border-radius:8px;padding:16px;min-height:268px}
.panel{display:flex;flex-wrap:wrap;gap:12px 40px}
.who{flex:1 1 170px;display:flex;flex-wrap:wrap;align-items:center;align-content:flex-start;gap:8px}.what{flex:999 1 min(480px,100%);min-width:0;display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
.fix{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}.fix code,.commands code{display:inline-block;background:var(--card);border:1px solid var(--rule);border-radius:4px;padding:3px 9px}
.commands{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}td .fix{margin-top:8px}
@supports selector(:has(*)){.panel{display:none}${IDS.map((id) => `.map-and-panel:has(#stop-${id}:checked) #panel-${id}`).join(",")}{display:flex}}
summary{cursor:pointer;padding:10px 0;color:var(--accent);font-weight:600}
.connections>details{margin-top:16px}
.scroll{overflow-x:auto}
table{width:100%;min-width:560px;border-collapse:collapse}
caption{text-align:left;font-weight:600;padding-bottom:12px}
th,td{padding:12px 16px 12px 0;text-align:left;vertical-align:top;border-bottom:1px solid var(--rule);overflow-wrap:break-word}
th:last-child,td:last-child{padding-right:0}tbody tr:last-child>*{border-bottom:0}
thead th{font-size:13px;font-weight:500;color:var(--muted);padding-top:0;white-space:nowrap}tbody th{font-weight:600;overflow-wrap:anywhere}
.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
dl{display:flex;flex-wrap:wrap;gap:20px 32px}dl>div{flex:1 1 200px;min-width:0;overflow-wrap:anywhere}dt{font-size:14px;color:var(--muted)}
footer{border-top:1px solid var(--rule);padding-top:16px}
@media (min-width:768px){main{padding:56px 40px 64px;gap:56px}h1{font-size:44px}}
@media (min-width:1120px){
.map-and-panel{flex-direction:column}.map{width:1040px;height:242px}.wide{display:block}.stacked{display:none}
.col{display:block;position:absolute;top:0;font-size:14px;line-height:20px;color:var(--muted)}.c2{left:182px}.c3{left:546px}.c4{left:728px}.c5{left:713px;top:219px;width:160px;text-align:center}
.stop{width:130px;height:84px;top:86px;flex-direction:column;align-items:flex-start;justify-content:center}
.at-claude{top:32px}.at-codex{left:0;top:140px}.at-runs{left:182px}.at-provider{left:364px}.at-vault{left:546px}.at-embeddings{left:728px}.at-mcp{left:910px}
.panels{padding:20px 24px;min-height:164px}.who{flex-direction:column;align-items:flex-start}
}
`;

export function renderDashboard(d: DashboardData): string {
  const { title, lead } = headline(d);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>vir: ${title}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header>
<div class="top"><div class="brand"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="M7 1l6 6-6 6-6-6z"/><circle cx="7" cy="7" r="1"/></svg>vir ${e(d.version)}</div>
<div class="muted">Snapshot from ${when(d.generatedAt)}. Run <code>vir ui</code> again to refresh.</div></div>
<h1>${title}</h1>
${lead === "" ? "" : `<p class="lead">${lead}</p>`}
</header>
${mapSection(d.connections, d.config !== "missing")}
${d.config === "valid" ? `${projectsSection(d.projects)}\n${recentSection(d)}` : ""}
<footer class="muted small"><p>This page holds your project names and queries, so don’t share it. It is saved at ~/.vir/ui.html and sends nothing anywhere.</p></footer>
</main>
</body>
</html>
`;
}
