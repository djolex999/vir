// Reads transcripts and scores the trial. Pure: no file access.
import { HEADING } from "./section.js";

export interface Use {
  id: string;
  kind: "cite" | "open";
  at: string;
  quote: string; // up to 300 characters around it
}

export interface SessionScan {
  sessionId: string;
  project: string;
  loadedAt: string | null; // when the lessons first loaded; null if they never did
  entrypoint: string | null;
  sidechain: boolean;
  typed: number; // owner's prompts that Claude answered with the lessons loaded
  firstPrompt: string; // the first of those
  uses: Use[];
}

export interface Window {
  appliedAt: string;
  removedAt: string | null;
  ids: string[];
}

export type Verdict = "helpful" | "none" | "misleading";

export interface Verdicts {
  exclude: string[]; // session ids
  uses: Record<string, Verdict>; // "<sessionId>:<id>"
}

export type Decision = "running" | "judge" | "keep" | "remove" | "pause" | "no-verdict";

const MAX_SESSIONS = 60;
const MIN_SESSIONS = 30;
const MIN_USED_SHARE = 0.1;
const MIN_HELPFUL_SHARE = 2 / 3;
const DEADLINE = new Date("2027-01-22T00:00:00+01:00"); // through January 21, Belgrade

const CITE = /\bvir:([0-9a-f]{8})\b/g;
const OPEN = /(?:^|[/\s"'])vir\/([0-9a-f]{8})\.md/g;
// In a call that names the notes folder, a bare file name counts too.
const OPEN_IN_FOLDER = /(?:^|[/\s"'])([0-9a-f]{8})\.md/g;
// Write and Edit on a copied note are upkeep, not use.
const READ_TOOLS = new Set(["Read", "Grep", "Bash"]);

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function objects(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

export class SessionScanner {
  private readonly scan: SessionScan;
  // Prompts Claude hasn't started answering. The index usually loads right
  // after the prompt is stored, so these still get the lessons.
  private unanswered: string[] = [];

  constructor(sessionId: string, project: string) {
    this.scan = {
      sessionId,
      project,
      loadedAt: null,
      entrypoint: null,
      sidechain: false,
      typed: 0,
      firstPrompt: "",
      uses: [],
    };
  }

  line(raw: string): void {
    let evt: unknown;
    try {
      evt = JSON.parse(raw);
    } catch {
      return; // a half-written last line of a live session
    }
    // api-request-blob lines repeat the whole prompt, citations included.
    if (!isObject(evt) || evt.type === "api-request-blob") return;
    const s = this.scan;
    const at = typeof evt.timestamp === "string" ? evt.timestamp : "";
    if (s.entrypoint === null && typeof evt.entrypoint === "string") s.entrypoint = evt.entrypoint;
    if (evt.isSidechain === true) s.sidechain = true;

    if (evt.type === "attachment" && isObject(evt.attachment) && evt.attachment.type === "instructions") {
      const hasLessons = objects(evt.attachment.files).some(
        (f) => f.type === "AutoMem" && typeof f.content === "string" && f.content.includes(HEADING),
      );
      if (hasLessons && s.loadedAt === null) {
        s.loadedAt = at;
        for (const prompt of this.unanswered) this.count(prompt);
      }
      return;
    }
    const content = isObject(evt.message) ? evt.message.content : undefined;
    // Agents start sessions from the desktop app too; only `origin` tells their
    // prompts from the owner's.
    const human = isObject(evt.origin) && evt.origin.kind === "human";
    if (evt.type === "user" && evt.isMeta !== true && human) this.typed(content);
    if (evt.type === "assistant") {
      this.unanswered = [];
      this.reply(content, at);
    }
  }

  result(): SessionScan {
    return this.scan;
  }

  // Tool results are user lines too, but carry no text block.
  private typed(content: unknown): void {
    const blocks =
      typeof content === "string" ? [content] : objects(content).flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []));
    if (blocks.length === 0) return;
    // The app puts its own reminders in front of the prompt.
    const prompt = blocks.join(" ").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ");
    const short = prompt.replace(/\s+/g, " ").trim().slice(0, 200);
    if (this.scan.loadedAt === null) this.unanswered.push(short);
    else this.count(short);
  }

  private count(prompt: string): void {
    this.scan.typed += 1;
    if (this.scan.firstPrompt === "") this.scan.firstPrompt = prompt;
  }

  private reply(content: unknown, at: string): void {
    for (const b of objects(content)) {
      if (b.type === "text" && typeof b.text === "string") this.collect(b.text, CITE, "cite", at);
      if (b.type === "tool_use" && typeof b.name === "string" && READ_TOOLS.has(b.name)) {
        const input = JSON.stringify(b.input ?? {});
        this.collect(input, input.includes("memory/vir") ? OPEN_IN_FOLDER : OPEN, "open", at);
      }
    }
  }

  private collect(text: string, pattern: RegExp, kind: Use["kind"], at: string): void {
    for (const m of text.matchAll(pattern)) {
      const id = m[1];
      if (id === undefined) continue;
      const from = Math.max(0, m.index - 150);
      this.scan.uses.push({ id, kind, at, quote: text.slice(from, from + 300).replace(/\s+/g, " ") });
    }
  }
}

// The sessions the trial counts, earliest first, with one use per lesson.
export function countable(scans: SessionScan[], windows: Record<string, Window>, exclude: string[]): SessionScan[] {
  // One session can be stored under the main checkout and a worktree.
  const merged = new Map<string, SessionScan>();
  for (const s of scans) {
    const seen = merged.get(s.sessionId);
    if (seen === undefined) {
      merged.set(s.sessionId, s);
      continue;
    }
    merged.set(s.sessionId, {
      ...seen,
      loadedAt: [seen.loadedAt, s.loadedAt].filter((t) => t !== null).sort()[0] ?? null,
      sidechain: seen.sidechain || s.sidechain,
      typed: Math.max(seen.typed, s.typed),
      firstPrompt: seen.firstPrompt || s.firstPrompt,
      uses: [...seen.uses, ...s.uses],
    });
  }

  const out: SessionScan[] = [];
  for (const s of merged.values()) {
    const w = windows[s.project];
    // The load time decides, not the start: a session can stay open for weeks.
    if (w === undefined || s.loadedAt === null || s.loadedAt < w.appliedAt) continue;
    if (w.removedAt !== null && s.loadedAt >= w.removedAt) continue;
    if (s.typed === 0 || s.sidechain || s.entrypoint?.startsWith("sdk") || exclude.includes(s.sessionId)) continue;
    const uses = s.uses.filter((u, i, all) => w.ids.includes(u.id) && all.findIndex((x) => x.id === u.id) === i);
    out.push({ ...s, uses });
  }
  return out.sort((a, b) => (a.loadedAt ?? "").localeCompare(b.loadedAt ?? "")).slice(0, MAX_SESSIONS);
}

// The pass marks from the spec. `removed`: projects whose lessons are already
// gone, so a misleading use there no longer asks for a pause.
export function decide(
  sessions: SessionScan[],
  verdicts: Verdicts,
  now: Date,
  removed: ReadonlySet<string> = new Set(),
): Decision {
  const uses = sessions.flatMap((s) =>
    s.uses.map((u) => ({ project: s.project, verdict: verdicts.uses[`${s.sessionId}:${u.id}`] })),
  );
  if (uses.some((u) => u.verdict === "misleading" && !removed.has(u.project))) return "pause";
  if (sessions.length < MAX_SESSIONS && now < DEADLINE) return "running";
  if (sessions.length < MIN_SESSIONS) return "no-verdict";
  if (sessions.filter((s) => s.uses.length > 0).length / sessions.length < MIN_USED_SHARE) return "remove";
  if (uses.some((u) => u.verdict === undefined)) return "judge";
  return uses.filter((u) => u.verdict === "helpful").length / uses.length >= MIN_HELPFUL_SHARE ? "keep" : "remove";
}
