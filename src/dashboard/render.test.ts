import { describe, expect, it } from "vitest";
import type { Connection, ConnectionId, ConnectionState, DashboardData, DashboardProject } from "./gather.js";
import { renderDashboard } from "./render.js";

const IDS: ConnectionId[] = ["claude", "codex", "runs", "provider", "vault", "embeddings", "mcp"];
const conn = (id: ConnectionId, state: ConnectionState = "connected", over: Partial<Connection> = {}): Connection => ({
  id,
  state,
  detail: `${id} detail`,
  lastActivity: null,
  fix: null,
  fixNote: null,
  ...over,
});
const conns = (states: Partial<Record<ConnectionId, ConnectionState>> = {}): Connection[] =>
  IDS.map((id) => conn(id, states[id]));
const project = (name: string, over: Partial<DashboardProject> = {}): DashboardProject => ({
  name,
  decision: "undecided",
  notes: 0,
  lastNote: null,
  sessions: 1,
  pending: 1,
  atRisk: 0,
  overdue: 0,
  ...over,
});
const data = (over: Partial<DashboardData> = {}): DashboardData => ({
  generatedAt: "2026-12-22T07:30:00.000Z",
  version: "0.42.0",
  config: "valid",
  connections: conns(),
  projects: { ok: true, data: [] },
  lastRun: { at: null, failure: null, lastProcessed: null },
  notes: { ok: true, data: { total: 0, last7Days: 0, latest: [] } },
  failures: null,
  queries: { ok: true, data: [] },
  ...over,
});
const h1 = (html: string): string | undefined => /<h1>(.*?)<\/h1>/.exec(html)?.[1];
const checked = (html: string): string[] => [...html.matchAll(/id="stop-(\w+)" checked/g)].map((m) => m[1]!);
// The class on a line between two stops, in both the wide and the stacked map.
const lines = (html: string, edge: string): string[] => [...html.matchAll(new RegExp(`class="line (\\w+)" data-edge="${edge}"`, "g"))].map((m) => m[1]!);

describe("renderDashboard: headline", () => {
  it.each([
    [{ provider: "broken", embeddings: "broken" }, "2 of 7 connections are broken"],
    [{ provider: "broken", mcp: "unknown" }, "1 of 7 connections is broken"],
    [{ mcp: "unknown" }, "1 of 7 checks has no answer yet"],
    [{ codex: "not-set-up" }, "Everything you set up is connected"],
  ] as const)("%o", (states, text) => {
    expect(h1(renderDashboard(data({ connections: conns(states) })))).toBe(text);
  });

  it("leads with setup when there is no config, and with doctor when it is broken", () => {
    const missing = renderDashboard(data({ config: "missing" }));
    expect(h1(missing)).toBe("vir isn’t set up yet");
    expect(missing).toContain("<code>vir init</code>");
    const invalid = renderDashboard(data({ config: "invalid" }));
    expect(h1(invalid)).toBe("vir’s config isn’t valid");
    expect(invalid).toContain("<code>vir doctor</code>");
  });
});

describe("renderDashboard: connection map", () => {
  it("gives each of the 7 stops one radio button and one panel", () => {
    const html = renderDashboard(data());
    for (const id of IDS) {
      expect(html.split(`id="stop-${id}"`)).toHaveLength(2);
      expect(html.split(`id="panel-${id}"`)).toHaveLength(2);
      expect(html).toContain(`:has(#stop-${id}:checked) #panel-${id}`);
    }
  });

  it.each([
    ["the first broken stop", { vault: "unknown", embeddings: "broken" }, "embeddings"],
    ["else the first unknown one", { vault: "unknown", codex: "not-set-up" }, "vault"],
    ["else Claude Code", {}, "claude"],
  ] as const)("opens %s", (_name, states, id) => {
    expect(checked(renderDashboard(data({ connections: conns(states) })))).toEqual([id]);
  });

  it("opens MCP without a config", () => {
    expect(checked(renderDashboard(data({ config: "missing" })))).toEqual(["mcp"]);
  });

  it("draws each line from the states at its ends", () => {
    const html = renderDashboard(data({ connections: conns({ codex: "not-set-up", embeddings: "broken" }) }));
    expect(lines(html, "claude-runs")).toEqual(["live", "live"]);
    expect(lines(html, "codex-runs")).toEqual(["off", "off"]);
    expect(lines(html, "vault-embeddings")).toEqual(["bad", "bad"]);
    expect(lines(html, "embeddings-mcp")).toEqual(["off", "off"]);
    expect(lines(html, "vault-mcp")).toEqual(["live", "live"]);
  });

  it("shows the fix, its note and the state in words", () => {
    const connections = conns();
    connections[3] = conn("provider", "broken", { fix: "vir doctor", fixNote: "makes one small model call", detail: "`x` failed" });
    const html = renderDashboard(data({ connections }));
    expect(html).toContain("<code>vir doctor</code>");
    expect(html).toContain("makes one small model call");
    expect(html).toContain("<code>x</code> failed");
    expect(html).toContain("Broken");
  });
});

describe("renderDashboard: projects", () => {
  const names = (html: string, caption: string): string[] => {
    const table = html.split(`<caption>${caption}</caption>`)[1]?.split("</table>")[0] ?? "";
    return [...table.matchAll(/<th scope="row">(.*?)<\/th>/g)].map((m) => m[1]!);
  };

  it("puts sessions closest to deletion first", () => {
    const html = renderDashboard(
      data({
        projects: {
          ok: true,
          data: [project("plain", { pending: 9 }), project("soon", { atRisk: 1 }), project("late", { overdue: 1 })],
        },
      }),
    );
    expect(names(html, "Undecided, with sessions waiting")).toEqual(["late", "soon", "plain"]);
    expect(html).toContain("<code>vir projects include &lt;name&gt;</code>");
  });

  it("lists 15 undecided projects and folds the rest", () => {
    const many = Array.from({ length: 18 }, (_, i) => project(`p${i}`, { pending: 2 }));
    const html = renderDashboard(data({ projects: { ok: true, data: many } }));
    expect(names(html, "Undecided, with sessions waiting")).toHaveLength(15);
    expect(html).toContain("Show the other 3 undecided projects (6 sessions)");
    expect(html).toContain("36 sessions in 18 projects");
  });

  it("separates included projects from the closed group", () => {
    const html = renderDashboard(
      data({
        projects: {
          ok: true,
          data: [
            project("kept", { decision: "include", notes: 3, pending: 0 }),
            project("dropped", { decision: "exclude", pending: 0 }),
            project("old", { pending: 0, sessions: 0, notes: 2 }),
          ],
        },
      }),
    );
    expect(names(html, "Included")).toEqual(["kept"]);
    expect(names(html, "Everything else")).toEqual(["dropped", "old"]);
    expect(html).toContain("none on disk");
  });
});

describe("renderDashboard: recent activity", () => {
  it("never claims a run succeeded, and shows why the last one failed", () => {
    const at = "2026-12-22T03:18:00.000Z";
    const good = renderDashboard(data({ lastRun: { at, failure: null, lastProcessed: null } }));
    expect(good).not.toMatch(/succe/i);
    const bad = renderDashboard(data({ lastRun: { at, failure: "no response", lastProcessed: null } }));
    expect(bad).toContain("no response");
    expect(bad).toMatch(/\d\d:\d\d\. <strong>Failed:<\/strong> no response/);
  });

  it("explains empty, switched-off and failed sections", () => {
    const html = renderDashboard(data({ queries: "off", notes: { ok: false, error: "Database trouble, run `vir status`." } }));
    expect(html).toContain("The query log is off");
    expect(html).toContain("Database trouble, run <code>vir status</code>.");
    expect(renderDashboard(data())).toContain("<code>vir run</code>");
  });
});

describe("renderDashboard: safety", () => {
  const evil = `<script>alert("1")</script>&'<img src=x>`;
  const html = renderDashboard(
    data({
      version: evil,
      connections: IDS.map((id) => conn(id, "broken", { detail: evil, lastActivity: evil, fix: evil, fixNote: evil })),
      projects: {
        ok: true,
        data: (["undecided", "include", "exclude"] as const).map((decision) => project(evil, { decision, lastNote: evil })),
      },
      lastRun: { at: evil, failure: evil, lastProcessed: evil },
      notes: { ok: true, data: { total: 1, last7Days: 1, latest: [{ title: evil, category: evil, project: evil, date: evil }] } },
      failures: evil,
      queries: { ok: true, data: [{ at: evil, source: "cli", hits: 1, text: evil }] },
    }),
  );

  it("escapes every value from outside", () => {
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain(`alert("1")`);
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes section errors too", () => {
    const out = renderDashboard(data({ projects: { ok: false, error: evil }, notes: { ok: false, error: evil }, queries: { ok: false, error: evil } }));
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<img");
  });

  it("blocks scripts and network requests, and holds no web address", () => {
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"`);
    expect(html).not.toMatch(/https?:/);
  });

  it("has the basics a screen reader needs", () => {
    expect(html).toContain('<html lang="en">');
    expect(html).toMatch(/<title>.+<\/title>/);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html.match(/<table/g)?.length).toBe(html.match(/<caption/g)?.length);
    expect(html).toContain("prefers-color-scheme: dark");
  });
});
