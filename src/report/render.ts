import { escapeXml as e } from "../daemon/launchd.js";
import { CSS, day, plural, section, table } from "../dashboard/render.js";
import { MAX_SHOWN, MIN_SESSIONS } from "./errors.js";
import type { ReportData } from "./gather.js";

// One static page, same rules as `vir ui`: no JavaScript, no network, and every
// value from a transcript or the repo goes through e(), as text only. Secrets
// are already gone: gather.ts redacts, so the JSON gets the same text.

const EXTRA_CSS = `
.said{font:.92em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:400;user-select:text}
th .why{display:block;font-weight:400;color:var(--muted);font-size:14px;margin-top:4px}
@media print{main{padding:0;gap:28px}section{break-inside:avoid}}
`;

const count = (n: number): string => n.toLocaleString("en-US");
const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`);

// Rows that stand for many messages, by key.
const BLOCKED: Record<string, string> = {
  approval: "Commands Claude Code didn’t run by itself<span class=\"why\">They needed approval, or it couldn’t check them.</span>",
  denied: "Calls that were denied<span class=\"why\">By the project’s settings or Claude Code’s own safety checks. Some of these blocks are right.</span>",
};

function errorsSection(d: ReportData): string {
  const { scan } = d;
  const note = `Failed tool calls seen in ${MIN_SESSIONS} or more sessions, top ${MAX_SHOWN} shown. Test and type errors are left out: they are part of the work.`;
  if (scan.recurring.length === 0) {
    return section("Errors that keep coming back", note, `<p>No error came back in ${MIN_SESSIONS} or more sessions.</p>`);
  }
  const rows = scan.recurring.map((r) => {
    const example = `<span class="said">${e(r.example)}</span>`;
    const what = BLOCKED[r.key] ?? `${example}${r.tool === "Bash" ? "" : `<span class="why">Tool: ${e(r.tool)}</span>`}`;
    return [what, `${r.sessions} of ${scan.sessions}`, count(r.times), day(r.lastSeen, "unknown")];
  });
  return section(
    "Errors that keep coming back",
    note,
    table("Recurring errors", [{ label: "What the agent saw" }, { label: "Sessions", number: true }, { label: "Times", number: true }, { label: "Last seen", number: true }], rows),
  );
}

function instructionsSection(d: ReportData): string {
  const title = "Loaded at the start of every session";
  if (d.instructions.length === 0) return section(title, "", "<p>No instruction files found.</p>");
  const tokens = d.instructions.reduce((n, f) => n + f.tokens, 0);
  const rows = d.instructions.map((f) => [e(f.label), kb(f.bytes), count(f.tokens)]);
  return section(
    title,
    `About ${count(Math.round(tokens / 100) * 100)} tokens before the first prompt. Estimated at 4 characters per token.`,
    table("Instruction files", [{ label: "File" }, { label: "Size", number: true }, { label: "Tokens, roughly", number: true }], rows),
  );
}

function outdatedSection(d: ReportData): string {
  const title = "Instructions that no longer match the code";
  const note = "Files, commands and packages named in CLAUDE.md or the README. Some can be false alarms, such as files git ignores.";
  if (d.outdated.length === 0) return section(title, note, "<p>Nothing outdated found.</p>");
  const rows = d.outdated.map((o) => [
    `<span class="said">${e(o.text)}</span>`,
    `${e(o.doc)}, line ${o.line}`,
    e(o.detail) + (o.now === null ? "" : `. Now: <span class="said">${e(o.now)}</span>`),
  ]);
  return section(title, note, table("Outdated instructions", [{ label: "It says" }, { label: "Where" }, { label: "What vir found" }], rows));
}

function lessonsSection(d: ReportData): string {
  if (d.lessons.length === 0) return "";
  const rows = d.lessons.map((l) => [`<span class="plain">${e(l.rule)}</span>`, String(l.sessions)]);
  return section("Lessons learned more than once", "", table("Accepted rules", [{ label: "Lesson" }, { label: "Sessions", number: true }], rows));
}

function staleNote(d: ReportData): string {
  if (d.behind === null || d.behind === 0) return "";
  return `<p><strong class="late">This checkout is old.</strong> Branch ${e(d.branch ?? "unknown")} is ${plural(d.behind, "commit")} behind the main branch, so the two sections below may not match what the team uses now. Update it and run <code>vir report</code> again.</p>\n`;
}

export function renderReport(d: ReportData): string {
  const n = d.scan.recurringTotal;
  const title = n === 0 ? `No recurring errors in ${e(d.project)}` : `${plural(n, "error")} ${n === 1 ? "keeps" : "keep"} coming back in ${e(d.project)}`;
  const period = d.scan.from === null ? "" : ` from ${day(d.scan.from)} to ${day(d.scan.to)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${CSS}${EXTRA_CSS}</style>
</head>
<body>
<main>
<header>
<div class="top"><div class="brand">vir ${e(d.version)}</div><div class="muted">${day(d.generatedAt)}</div></div>
<h1>${title}</h1>
<p class="lead">From ${plural(d.scan.sessions, "Claude Code session")} on this computer${period}, with ${count(d.scan.toolCalls)} tool calls and ${count(d.scan.errors)} that failed.</p>
</header>
${errorsSection(d)}
${staleNote(d)}${instructionsSection(d)}
${outdatedSection(d)}
${lessonsSection(d)}
<footer class="muted small"><p>Made on this computer without any AI, and sent nowhere. Known kinds of keys and passwords are removed, but some can be missed, so read this page before you share it.</p></footer>
</main>
</body>
</html>
`;
}
