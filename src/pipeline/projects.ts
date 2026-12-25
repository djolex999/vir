import { closeSync, existsSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { computeCost, type PricingOverrides } from "../cost/pricing.js";
import { isSubscriptionProvider } from "./subscription.js";
import type { Config } from "../config.js";

// Dependency-injection seam for tests: list the sub-DIRECTORIES of a path,
// [] on any error; tell whether a directory is a git checkout. The defaults
// read the real filesystem.
export interface DecodeDeps {
  readDir: (path: string) => string[];
  isRepo: (path: string) => boolean;
}

// `.git` is a file in linked worktrees and submodules, so any kind counts.
const defaultIsRepo = (path: string): boolean => existsSync(join(path, ".git"));

function defaultReadDir(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// Claude Code encodes a session's cwd into the transcript dir name by
// replacing every non-alphanumeric character with "-". Apply the same
// encoding to real dir names so on-disk candidates compare against the
// encoded segments byte-for-byte.
export function encodeSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "-");
}

// Walk the real filesystem from `cur`, consuming `remaining` (the encoded
// path with its leading dash stripped). Dashes are ambiguous — they encode
// both path separators and literal dashes/dots/spaces — so try candidates
// longest-encoding-first and backtrack: only a FULL resolution counts.
// Returns the on-disk path of the resolved leaf, or null.
function resolveEncoded(
  cur: string,
  remaining: string,
  readDir: (path: string) => string[],
): string | null {
  const candidates = readDir(cur)
    .map((name) => ({ name, enc: encodeSegment(name) }))
    .filter(
      ({ enc }) =>
        enc.length > 0 &&
        (enc === remaining || remaining.startsWith(enc + "-")),
    )
    .sort((a, b) => b.enc.length - a.enc.length);
  for (const { name, enc } of candidates) {
    if (enc === remaining) return join(cur, name);
    const leaf = resolveEncoded(
      join(cur, name),
      remaining.slice(enc.length + 1),
      readDir,
    );
    if (leaf !== null) return leaf;
  }
  return null;
}

// "/.claude/worktrees/" under the dash encoding.
const WORKTREE_MARKER = "--claude-worktrees-";

// Decode a transcript directory name ("-Users-me-projects-my-app") to its
// project name ("my-app") by resolving the encoded absolute path against
// directories that actually exist on disk, longest match wins. Falls back to
// the raw dir name when nothing fully resolves — never throws, never guesses.
export function decodeProjectName(
  dirName: string,
  projectsDir: string,
  deps?: Partial<DecodeDeps>,
): string {
  const readDir = deps?.readDir ?? defaultReadDir;
  const name =
    dirName.includes("/") && dirName.startsWith(projectsDir)
      ? basename(dirName)
      : dirName;
  if (!name.startsWith("-")) return name;
  // A Claude Code worktree (<repo>/.claude/worktrees/<name>) belongs to its
  // parent repo's project and inherits that decision. Resolve only the
  // prefix, so a since-deleted worktree still maps home; if the parent
  // doesn't resolve either, fall through to the plain decode.
  const wt = name.indexOf(WORKTREE_MARKER);
  if (wt > 0) {
    const parent = resolveEncoded("/", name.slice(1, wt), readDir);
    if (parent !== null) return basename(parent);
  }
  const leaf = resolveEncoded("/", name.slice(1), readDir);
  return leaf === null ? name : basename(leaf);
}

// Test runs, scripts and folder-less desktop chats start sessions in throwaway
// directories. One undecided project each buried the real ones (224 of 383 on
// the reference machine), so they all share this one.
export const TEMP_PROJECT = "temp-folders";

// The system temp roots, plus the per-chat folders the Claude desktop app makes.
// Takes the encoded cwd, so it also works once the folder is gone.
const TEMP_FOLDER =
  /^-(?:private-)?(?:tmp|var-tmp|var-folders)(?:-|$)|-Application-Support-Claude-scratch-workspaces-/;

export function isTempFolder(encodedCwd: string): boolean {
  return TEMP_FOLDER.test(encodedCwd);
}

// Agents that delegate work make one `.worktrees/<task>` folder per task. When
// `.worktrees` sits beside the repos, nothing in the path says which repo the
// task was for, so those share this project instead of adding one each.
export const WORKTREE_PROJECT = "worktree-folders";

// "/.worktrees/" under the dash encoding. Never matches WORKTREE_MARKER.
const PLAIN_WORKTREE_MARKER = "--worktrees-";

type Decisions = Record<string, "include" | "exclude">;

// The project of a `<parent>/.worktrees/<task>` session: the parent's when the
// parent is a repo, else the shared one. Null = not such a folder, or the
// parent is gone and there is nothing to go by. Only the prefix is resolved,
// so it also works once the task's folder is deleted.
function worktreeFolderProject(encodedCwd: string, deps?: Partial<DecodeDeps>): string | null {
  const at = encodedCwd.indexOf(PLAIN_WORKTREE_MARKER);
  if (at <= 0 || encodedCwd.includes(WORKTREE_MARKER)) return null;
  const parent = resolveEncoded("/", encodedCwd.slice(1, at), deps?.readDir ?? defaultReadDir);
  if (parent === null) return null;
  return (deps?.isRepo ?? defaultIsRepo)(parent) ? basename(parent) : WORKTREE_PROJECT;
}

// A deleted folder can't be decoded back to the name its exclusion was saved
// under, so the saved names are matched against the encoded path instead.
const excludedNames = (decisions: Decisions): string[] =>
  Object.keys(decisions).filter((k) => decisions[k] === "exclude");

// Only a maybe: "fix-secret" is either that folder or `fix/secret`.
const endsInExcluded = (encodedCwd: string, decisions: Decisions): boolean =>
  excludedNames(decisions).some((k) => encodedCwd.endsWith(`-${encodeSegment(k)}`));

function excludedTask(encodedCwd: string, decisions: Decisions): string | undefined {
  const task = encodedCwd.slice(encodedCwd.lastIndexOf(PLAIN_WORKTREE_MARKER) + PLAIN_WORKTREE_MARKER.length);
  return excludedNames(decisions).find((k) => encodeSegment(k) === task);
}

// An undecided project that may be a deleted temp or task folder the user
// excluded. `vir run` waits for a decision on it like on any undecided project;
// whatever reads undecided projects has to leave it out.
export function mayBeExcluded(project: string, decisions: Decisions): boolean {
  return (
    decisions[project] === undefined &&
    (isTempFolder(project) || project.includes(PLAIN_WORKTREE_MARKER)) &&
    endsInExcluded(project, decisions)
  );
}

// The project a folder counts towards. A folder the user already decided on by
// name keeps that name, and with it the decision. The exception: an excluded
// task folder joins the shared project while that is excluded too, so the old
// one-off entries leave the list.
export function folderProjectName(
  name: string,
  encodedCwd: string,
  decisions: Decisions,
  deps?: Partial<DecodeDeps>,
): string {
  const own = decisions[name];
  const deleted = name === encodedCwd;
  if (isTempFolder(encodedCwd)) {
    if (own !== undefined) return name;
    const read = projectDecision(TEMP_PROJECT, decisions) !== "exclude";
    return read && deleted && endsInExcluded(encodedCwd, decisions) ? name : TEMP_PROJECT;
  }
  const project = worktreeFolderProject(encodedCwd, deps);
  if (project === null) return name;
  if (own === "include") return name;
  // Nothing under an excluded shared project is read, so no need to look closer.
  if (project === WORKTREE_PROJECT && projectDecision(project, decisions) === "exclude") return project;
  if (own === "exclude") return name;
  if (!deleted) return project;
  return excludedTask(encodedCwd, decisions) ?? (endsInExcluded(encodedCwd, decisions) ? name : project);
}

// The saved decision, or the built-in one: the shared folder projects are
// excluded until the user includes them. Undefined = undecided.
export function projectDecision(name: string, decisions: Decisions): "include" | "exclude" | undefined {
  return decisions[name] ?? (name === TEMP_PROJECT || name === WORKTREE_PROJECT ? "exclude" : undefined);
}

// A transcript's category from its on-disk layout. Real shapes:
//   <projectsDir>/<encoded>/<session-id>.jsonl                          session
//   <projectsDir>/<encoded>/<sid>/subagents/agent-*.jsonl               sidechain
//   <projectsDir>/<encoded>/<sid>/subagents/workflows/wf_*/agent-*.jsonl workflow
// Both nested kinds are agent-internal execution, not user knowledge. The
// `subagents` marker must sit BELOW the encoded project dir — a project
// literally named "subagents" stays a session. Anything not under
// projectsDir is a session: never guess.
export type TranscriptCategory = "session" | "workflow" | "sidechain";

export function classifyTranscript(
  path: string,
  projectsDir: string,
): TranscriptCategory {
  const rel = relative(projectsDir, path);
  if (rel.startsWith("..")) return "session";
  const segments = rel.split(sep);
  // segments[0] is the encoded project dir; look for `subagents` below it.
  const subIdx = segments.indexOf("subagents", 1);
  if (subIdx === -1) return "session";
  const below = segments.slice(subIdx + 1);
  const isWorkflow = below.some(
    (s) => s === "workflows" || s.startsWith("wf_"),
  );
  return isWorkflow ? "workflow" : "sidechain";
}

// SDK launch signature: the first `type:"user"` line's `entrypoint` starting
// with "sdk" marks an agent-internal transcript (review/verify harness agents
// stored top-level). Keyed on entrypoint ONLY — promptSource reads "sdk" even
// on desktop-launched human sessions (the C23 serbeval trap), and turn count
// would kill single-prompt autonomous runs. Returns the entrypoint, or null
// for human sessions, truncated heads, or anything unparseable — a miss here
// falls through to the parser backstop, never to a paid call.
export function sniffAgentEntrypoint(head: string): string | null {
  for (const line of head.split("\n")) {
    if (line.trim().length === 0) continue;
    let evt: { type?: unknown; entrypoint?: unknown };
    try {
      evt = JSON.parse(line) as { type?: unknown; entrypoint?: unknown };
    } catch {
      // truncated tail line or garbage — never a user line we can trust
      continue;
    }
    if (evt.type !== "user") continue;
    return typeof evt.entrypoint === "string" &&
      evt.entrypoint.startsWith("sdk")
      ? evt.entrypoint
      : null;
  }
  return null;
}

// Chunk size for the scan-time sniff. Review-agent first prompts embed whole
// diffs, so the first user line can be >100KB — and a queue-operation enqueue
// preamble DUPLICATES that prompt before it (observed: 133KB enqueue + 134KB
// user line, neither alone over one chunk, together past it). So the reader
// below keeps appending chunks until a COMPLETE user line is buffered instead
// of stopping at a fixed byte count — raising the constant would just lose
// the same race at a bigger size, since the preamble scales with the prompt.
export const SNIFF_HEAD_BYTES = 262_144;
// Hard ceiling — a pathological transcript must not drag the scan toward a
// full-file read. Past this, the sniff gives up (null → interactive; never
// downgrade what we can't see — the parser backstop still catches it later).
export const SNIFF_CAP_BYTES = 4 * SNIFF_HEAD_BYTES;

// True when a complete line in the buffer parses as a user event. The final
// line is complete only at EOF — a mid-line chunk boundary must not count.
function hasCompleteUserLine(head: string, eof: boolean): boolean {
  const lines = head.split("\n");
  const complete = eof ? lines.length : lines.length - 1;
  for (let i = 0; i < complete; i++) {
    const line = lines[i];
    if (line === undefined || line.trim().length === 0) continue;
    try {
      if ((JSON.parse(line) as { type?: unknown }).type === "user") return true;
    } catch {
      // non-JSON or garbage line — keep scanning
    }
  }
  return false;
}

export function readTranscriptHead(
  path: string,
  bytes: number = SNIFF_HEAD_BYTES,
  cap: number = SNIFF_CAP_BYTES,
): string {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(bytes);
      // Decode from the concatenated bytes each round — decoding chunks
      // separately would corrupt a multi-byte char split across a boundary.
      const chunks: Buffer[] = [];
      let pos = 0;
      for (;;) {
        const n = readSync(fd, buf, 0, bytes, pos);
        chunks.push(Buffer.from(buf.subarray(0, n)));
        pos += n;
        const eof = n < bytes;
        const head = Buffer.concat(chunks).toString("utf8");
        if (eof || pos >= cap || hasCompleteUserLine(head, eof)) return head;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

// Rough triage category for the init wizard's counts line
// ("21 interactive · 67 SDK-launched · 9 stubs"). Display-only — the run
// gate uses sniffAgentEntrypoint directly. A stub is a tiny COMPLETE
// transcript (head covers the whole file) with ≤10 non-blank lines: /clear
// markers and aborted launches. A truncated head is always interactive —
// never downgrade what we can't see.
export function categorizeTranscriptHead(
  head: string,
  sizeBytes: number,
): "agent" | "stub" | "interactive" {
  if (sniffAgentEntrypoint(head) !== null) return "agent";
  const complete = head.length >= sizeBytes;
  const lines = head.split("\n").filter((l) => l.trim().length > 0).length;
  return complete && lines <= 10 ? "stub" : "interactive";
}

// The per-session effective decision for a run. "flag-skip" means a one-off
// run flag (--only / --exclude-project) put the session out of scope for THIS
// run only — no DB row, no config change. Config decisions are checked first
// so an excluded project always records its "project-excluded" row even when
// --only names it.
export type ProjectDecision = "include" | "exclude" | "pending" | "flag-skip";

export interface RunProjectFlags {
  only?: string[];
  excludeProject?: string[];
}

export function decideProject(
  name: string,
  configured: Record<string, "include" | "exclude">,
  flags?: RunProjectFlags,
): ProjectDecision {
  const configuredDecision = projectDecision(name, configured);
  if (configuredDecision === "exclude") return "exclude";
  if (flags?.excludeProject?.includes(name) === true) return "flag-skip";
  if (
    flags?.only !== undefined &&
    flags.only.length > 0 &&
    !flags.only.includes(name)
  ) {
    return "flag-skip";
  }
  return configuredDecision === "include" ? "include" : "pending";
}

// The project dir is the FIRST segment under projectsDir — workflow and
// subagent transcripts nest deeper (<encoded>/<session-id>/wf_*.jsonl) and
// belong to their project, not the inner dir.
export function projectDirOf(path: string, projectsDir: string): string {
  const rel = relative(projectsDir, path);
  return !rel.startsWith("..") && rel.includes(sep)
    ? (rel.split(sep)[0] ?? basename(dirname(path)))
    : basename(dirname(path));
}

// A single transcript's decoded project name — the same name groupByProject
// and the project decisions use, so the classifier's project hint agrees
// with them.
export function projectNameFor(
  path: string,
  projectsDir: string,
  deps?: Partial<DecodeDeps>,
): string {
  return decodeProjectName(projectDirOf(path, projectsDir), projectsDir, deps);
}

export interface ProjectGroup {
  name: string;
  sessions: Array<{ path: string; hash: string; size: number }>;
  totalBytes: number;
}

// Group discovered sessions by decoded project name. Two transcript dirs can
// decode to the same project (rare, but a renamed cwd does it) — they merge.
// The decode cache matters: decodeProjectName walks the filesystem, and a
// scan can hold hundreds of sessions across a handful of dirs.
export function groupByProject(
  sessions: Array<{ path: string; hash: string; size: number }>,
  projectsDir: string,
  deps?: Partial<DecodeDeps>,
): Map<string, ProjectGroup> {
  const cache = new Map<string, string>();
  const groups = new Map<string, ProjectGroup>();
  for (const s of sessions) {
    const dirName = projectDirOf(s.path, projectsDir);
    let name = cache.get(dirName);
    if (name === undefined) {
      name = decodeProjectName(dirName, projectsDir, deps);
      cache.set(dirName, name);
    }
    let g = groups.get(name);
    if (!g) {
      g = { name, sessions: [], totalBytes: 0 };
      groups.set(name, g);
    }
    g.sessions.push(s);
    g.totalBytes += s.size;
  }
  return groups;
}

// Rough per-session cost estimate from raw transcript size — for the triage
// UIs (init multi-select, undecided prompt, `vir projects`), NOT billing.
// Derivation from real dry-run calibration: transcript prose+tools ≈ half the
// JSONL bytes, the moderate tool filter keeps ~45% of that, chars/3 density
// → distill input ≈ bytes/13; classify sees prose only ≈ bytes/60. Upper
// bound: heuristic-filtered sessions actually cost nothing.
const DISTILL_BYTES_PER_TOKEN = 13;
const CLASSIFY_BYTES_PER_TOKEN = 60;
const MAX_DISTILL_INPUT_TOKENS = 150_000;
const MAX_CLASSIFY_INPUT_TOKENS = 30_000;

export function estimateSessionCost(
  provider: Config["provider"],
  classifyModel: string,
  distillModel: string,
  sizeBytes: number,
  pricing?: PricingOverrides,
  kieTopUpTier?: "standard" | "high",
): number {
  // Subscription path: the dollar estimate is genuinely $0 — the real cost is
  // Claude Code quota, which has no meter to estimate against.
  if (isSubscriptionProvider(provider)) return 0;
  const classifyIn = Math.min(
    Math.ceil(sizeBytes / CLASSIFY_BYTES_PER_TOKEN),
    MAX_CLASSIFY_INPUT_TOKENS,
  );
  const distillIn = Math.min(
    Math.ceil(sizeBytes / DISTILL_BYTES_PER_TOKEN),
    MAX_DISTILL_INPUT_TOKENS,
  );
  return (
    computeCost(provider, classifyModel, classifyIn, 350, pricing, kieTopUpTier) +
    computeCost(provider, distillModel, distillIn, 4500, pricing, kieTopUpTier)
  );
}
