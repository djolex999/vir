import { createReadStream, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { encodeSegment, readTranscriptHead, sniffAgentEntrypoint } from "../pipeline/projects.js";
import { redact } from "./redact.js";

// `vir report`: the errors a project's agents keep running into, counted from
// Claude Code's transcripts. Deterministic, so it says what happened and never why.

export const MIN_SESSIONS = 3;
export const MAX_SHOWN = 10;
const MAX_EXAMPLE = 220;

export interface RecurringError {
  key: string;
  tool: string;
  // One message as it appeared, redacted. Empty for approval and denied calls.
  example: string;
  sessions: number;
  times: number;
  lastSeen: string | null;
}

export interface ErrorScan {
  sessions: number;
  toolCalls: number;
  errors: number;
  from: string | null;
  to: string | null;
  // The top MAX_SHOWN; recurringTotal counts all of them.
  recurring: RecurringError[];
  recurringTotal: number;
}

const REFUSED = /^(The user doesn't want to|\[Request interrupted)/;
// Claude Code's own messages for a call it didn't run. They are worded many
// ways and quote the command, so each kind is one group without an example.
const APPROVAL =
  /requires approval|can't be checked before it runs|expansion obfuscation|^Brace expansion|was blocked\. For security|untrusted hooks|cannot be resolved statically/;
const DENIED = /^Permission (for|to) .*\bdenied\b|was blocked by a deny rule/;

// Shells and Python name what is missing. Checked first: "zsh:1: …" looks like
// a search hit and "-bash: …" like a diff.
const NOT_INSTALLED = /\bcommand not found\b|\bNo module named\b/;
const SAYS_ERROR =
  /\b(error|cannot|can't|could not|couldn't|unable to|not found|no such file|not installed|not allowed|not permitted|permission denied|unsupported|missing|failed|fatal|invalid|unknown (option|command)|timed out|refused|does not exist|unmatched|no matches found)\b/i;
// Tests, types and lint fail many times on the way to working code. That is the work.
const NORMAL_WORK = [
  /^(FAIL|FAILED|×|✗|❯|AssertionError|Tests?:? |Test (Files|Suites)|--- FAIL)/,
  /Failed Tests \d/,
  /^=*\s*\d+ (failed|passed|errors?)\b/,
  /^test result: /,
  /\berror(\[E\d+\]| TS(?!2307)\d+)/,
  /^error: (could not compile|aborting due to)/,
  /^Found \d+ errors?\b/,
  /: error: .*\[[\w-]+\]$/,
  /^\d+:\d+\s+(error|warning)\b/,
  /^✖ \d+ problems?/,
];
// Printed content rather than a message: search hits, diffs, markdown, code.
const CONTENT = /^([\w@./-]+:\d+[:-]|[+\-#>|*] ?|[{}]|(const|let|var|import|export|return|throw|if|for|while|function|class|def)\b)|[;{]$/;

// The Claude app driving itself: nothing in the project causes or fixes these.
const APP_TOOL = /^mcp__(ccd_(?!pr__)\w+?|computer-use|terminal)__/;
const APP_MESSAGE = /gave no verdict for|does not match this schema/;

export function errorLine(text: string, shell = true): string | null {
  const lines = text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/<\/?tool_use_error>/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "" && !/^Exit code \d+$/.test(l));
  const first = lines[0]?.trim();
  if (first === undefined || REFUSED.test(first)) return null;
  if (APPROVAL.test(first) || DENIED.test(first)) return first;
  // The exception is the first line after the last traceback that isn't
  // indented. What the program printed after it is data, not the error.
  const trace = lines.findLastIndex((l) => l.trim().startsWith("Traceback (most recent call last)"));
  if (trace !== -1) return lines.slice(trace + 1).find((l) => /^\S/.test(l)) ?? null;
  const said = lines
    .map((l) => l.trim())
    .find((l) => NOT_INSTALLED.test(l) || (SAYS_ERROR.test(l) && !NORMAL_WORK.some((re) => re.test(l)) && !CONTENT.test(l)));
  return said ?? (shell ? null : first);
}

// Worktrees of one repo, ids and counts must not split a group. Relative paths
// stay: "no such file" is only worth fixing when it is the same file.
function groupKey(line: string): string {
  return line
    .replace(/\b[0-9a-f]{7,}(-[0-9a-f]{4,})*\b/gi, "#")
    .replace(/\d+/g, "#")
    .replace(/={2,}/g, "==")
    .replace(/\*\.[\w.]+/g, "*.x")
    .replace(/\S*node_modules[^\s:]*/g, "node_modules")
    .toLowerCase();
}

interface Block {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
  content?: unknown;
}
interface Line {
  uuid?: unknown;
  cwd?: unknown;
  isSidechain?: unknown;
  timestamp?: unknown;
  message?: { content?: unknown };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ text?: unknown }>).map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");
}

// A folder name encodes its path with every separator as "-", so `my-app-api`
// also starts with `my-app`. Each line's own `cwd` settles it later. Oldest
// first, so a resumed session's copied lines belong to the original.
function transcripts(root: string, projectsDir: string): string[] {
  let folders: string[];
  try {
    folders = readdirSync(projectsDir).filter((d) => d.startsWith(encodeSegment(root)));
  } catch {
    return [];
  }
  return folders
    .flatMap((d) => {
      try {
        return readdirSync(join(projectsDir, d))
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => join(projectsDir, d, f))
          .map((path) => ({ path, mtime: statSync(path).mtimeMs }));
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path))
    .map((f) => f.path);
}

function clip(s: string): string {
  return s.length <= MAX_EXAMPLE ? s : `${s.slice(0, MAX_EXAMPLE).replace(/\s+\S*$/, "")}…`;
}

export async function scanErrors(root: string, projectsDir: string): Promise<ErrorScan> {
  const scan: ErrorScan = { sessions: 0, toolCalls: 0, errors: 0, from: null, to: null, recurring: [], recurringTotal: 0 };
  const groups = new Map<string, RecurringError & { in: Set<string> }>();
  // Across files: a resumed session starts with a copy of the old one.
  const tools = new Map<string, string>();
  const failed = new Set<string>();
  const lines = new Set<string>();
  const inside = (cwd: string): boolean => cwd === root || cwd.startsWith(`${root}/`);
  const relative = (s: string): string =>
    s.replaceAll(`${root}/`, "").replace(/\.claude\/worktrees\/[^/\s]+\//g, "");

  for (const file of transcripts(root, projectsDir)) {
    if (sniffAgentEntrypoint(readTranscriptHead(file)) !== null) continue;
    let counted = false;
    try {
      for await (const raw of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
        let line: Line;
        try {
          line = JSON.parse(raw) as Line;
        } catch {
          continue;
        }
        if (typeof line !== "object" || line === null) continue;
        if (line.isSidechain === true || typeof line.cwd !== "string" || !inside(line.cwd)) continue;
        if (typeof line.uuid === "string") {
          if (lines.has(line.uuid)) continue;
          lines.add(line.uuid);
        }
        if (!counted) scan.sessions += 1;
        counted = true;
        const at = typeof line.timestamp === "string" ? line.timestamp : null;
        if (at !== null && (scan.from === null || at < scan.from)) scan.from = at;
        if (at !== null && (scan.to === null || at > scan.to)) scan.to = at;
        if (!Array.isArray(line.message?.content)) continue;
        for (const b of line.message.content as Block[]) {
          if (b?.type === "tool_use" && typeof b.id === "string" && !tools.has(b.id)) {
            tools.set(b.id, typeof b.name === "string" ? b.name : "unknown");
            scan.toolCalls += 1;
          }
          if (b?.type !== "tool_result" || b.is_error !== true) continue;
          const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
          if (failed.has(id)) continue;
          const tool = tools.get(id) ?? "unknown";
          const text = textOf(b.content);
          if (REFUSED.test(text)) continue;
          failed.add(id);
          scan.errors += 1;
          const said = errorLine(text, tool === "Bash");
          if (said === null || APP_TOOL.test(tool) || APP_MESSAGE.test(said)) continue;
          const blocked = DENIED.test(said) ? "denied" : APPROVAL.test(said) ? "approval" : null;
          const example = blocked === null ? clip(redact(relative(said)).replace(/^[.\s|]+(?=\S+\s)/, "")) : "";
          const key = blocked ?? `${tool}: ${groupKey(example)}`;
          const g = groups.get(key) ?? { key, tool, example, sessions: 0, times: 0, lastSeen: null, in: new Set<string>() };
          g.times += 1;
          g.in.add(file);
          if (at !== null && (g.lastSeen === null || at > g.lastSeen)) g.lastSeen = at;
          groups.set(key, g);
        }
      }
    } catch {
      // Deleted or unreadable while reading: keep what was counted.
    }
  }

  const recurring = [...groups.values()]
    .filter((g) => g.in.size >= MIN_SESSIONS)
    .map(({ in: seen, ...g }) => ({ ...g, sessions: seen.size }))
    .sort((a, b) => b.sessions - a.sessions || b.times - a.times || a.key.localeCompare(b.key));
  scan.recurringTotal = recurring.length;
  scan.recurring = recurring.slice(0, MAX_SHOWN);
  return scan;
}
