import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { scrub } from "./scrubber.js";
import { renderToolResult, renderToolUse } from "./toolCallFilter.js";
import type { ParsedSession, TranscriptLine } from "./types.js";

const FILE_TOOLS = new Set([
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "MultiEdit",
]);

// What the user typed, without what the harness injected into the same message
// (skill bodies, compaction summaries, reminders). Reminders carry CLAUDE.md,
// so keeping them would make vir re-distill its own gotchas.
function typedText(evt: TranscriptLine, text: string): string {
  if (evt.isMeta === true || evt.isCompactSummary === true) return "";
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
}

// projectSlug: the decoded project name (projectNameFor) when the caller has
// it; defaults to the raw encoded transcript dir.
export function parseSession(
  path: string,
  hash: string,
  projectSlug: string = basename(dirname(path)),
): ParsedSession {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);

  let startedAt: string | null = null;
  let endedAt: string | null = null;
  let toolCallCount = 0;
  let isSidechain = false;
  let entrypoint: string | null = null;
  const branches = new Set<string>();
  const modelLines = new Map<string, number>();
  const filesTouched = new Set<string>();
  const assistantBlocks: string[] = [];
  const userBlocks: string[] = [];
  // Chronological prose + tool blocks for the distill stage.
  const transcriptParts: string[] = [];
  // tool_result blocks carry only a tool_use_id, not the tool name; resolve it
  // from the tool_use we saw earlier in the stream.
  const toolNameById = new Map<string, string>();

  for (const line of lines) {
    let evt: TranscriptLine;
    try {
      evt = JSON.parse(line) as TranscriptLine;
    } catch {
      continue;
    }

    if (evt.isSidechain === true) isSidechain = true;
    if (
      entrypoint === null &&
      evt.type === "user" &&
      typeof evt.entrypoint === "string"
    ) {
      entrypoint = evt.entrypoint;
    }

    // "HEAD" is a detached checkout and names no branch.
    if (
      typeof evt.gitBranch === "string" &&
      evt.gitBranch.length > 0 &&
      evt.gitBranch !== "HEAD"
    ) {
      branches.add(evt.gitBranch);
    }

    const ts = typeof evt.timestamp === "string" ? evt.timestamp : null;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    // Claude Code also logs its raw API requests here (api-request-blob): the
    // system prompt, CLAUDE.md and a second copy of the conversation.
    if (typeof evt.type === "string" && evt.type !== "user" && evt.type !== "assistant") {
      continue;
    }

    const msg = evt.message ?? evt;
    const role = typeof msg.role === "string" ? msg.role : evt.role;
    const content = msg.content ?? evt.content;

    // "<synthetic>" marks messages Claude Code wrote itself (e.g. an API
    // error placeholder), not a model.
    const model = evt.message?.model;
    if (
      role === "assistant" &&
      typeof model === "string" &&
      model.length > 0 &&
      model !== "<synthetic>"
    ) {
      modelLines.set(model, (modelLines.get(model) ?? 0) + 1);
    }

    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        const blockType = typeof b.type === "string" ? b.type : null;

        if (blockType === "text" && typeof b.text === "string") {
          if (role === "assistant") assistantBlocks.push(b.text);
          else if (role === "user") userBlocks.push(b.text);
          const kept = role === "user" ? typedText(evt, b.text) : b.text;
          if (kept.length > 0) transcriptParts.push(kept);
        }

        if (blockType === "tool_use") {
          toolCallCount += 1;
          const toolName = typeof b.name === "string" ? b.name : "";
          const input = (b.input as Record<string, unknown> | undefined) ?? {};
          if (typeof b.id === "string" && toolName)
            toolNameById.set(b.id, toolName);
          if (FILE_TOOLS.has(toolName)) {
            const fp =
              typeof input.file_path === "string"
                ? input.file_path
                : typeof input.path === "string"
                  ? input.path
                  : null;
            if (fp) filesTouched.add(fp);
          }
          transcriptParts.push(
            renderToolUse(toolName || "unknown", safeStringify(input)),
          );
        }

        if (blockType === "tool_result") {
          const id =
            typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
          const name = (id && toolNameById.get(id)) || "unknown";
          transcriptParts.push(
            renderToolResult(
              name,
              extractToolResultContent(b.content),
              b.is_error === true,
            ),
          );
        }
      }
    } else if (typeof content === "string") {
      if (role === "assistant") assistantBlocks.push(content);
      else if (role === "user") {
        userBlocks.push(content);
        const kept = typedText(evt, content);
        if (kept.length > 0) transcriptParts.push(kept);
      }
    }
  }

  const assistantText = assistantBlocks.join("\n\n");
  const userText = userBlocks.join("\n\n");
  const transcriptText = transcriptParts.join("\n\n");
  const rawSummary = buildRawSummary({
    userText,
    assistantText,
    toolCallCount,
    filesTouched: [...filesTouched],
  });

  return {
    path,
    hash,
    sessionId: basename(path, ".jsonl"),
    projectSlug,
    startedAt,
    endedAt,
    lineCount: lines.length,
    toolCallCount,
    filesTouched: [...filesTouched],
    assistantText,
    userText,
    rawSummary,
    transcriptText,
    isSidechain,
    entrypoint,
    branches: [...branches],
    // Most lines first; ties keep first-seen order (Map insertion + stable sort).
    models: [...modelLines.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([m]) => m),
  };
}

// tool_use inputs are arbitrary JSON; never let a stringify failure kill a
// whole session parse.
function safeStringify(input: unknown): string {
  try {
    return JSON.stringify(input) ?? "{}";
  } catch {
    return "{}";
  }
}

// A tool_result's content is either a plain string or an array of content
// blocks (text/image/…). Flatten to text; represent non-text blocks compactly.
export function extractToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
    else if (typeof p.type === "string") parts.push(`[${p.type}]`);
  }
  return parts.join("\n");
}

export function buildRawSummary(opts: {
  userText: string;
  assistantText: string;
  toolCallCount: number;
  filesTouched: string[];
}): string {
  // Scrub before cutting: half a key no longer matches any scrub pattern.
  const userPreview = truncate(scrub(opts.userText), 4000);
  const assistantPreview = truncate(scrub(opts.assistantText), 8000);
  return [
    `# User messages\n${userPreview}`,
    `# Assistant messages\n${assistantPreview}`,
    `# Tool calls: ${opts.toolCallCount}`,
    `# Files touched (${opts.filesTouched.length}):\n${opts.filesTouched.slice(0, 50).join("\n")}`,
  ].join("\n\n");
}

// Keeps both ends: how a session turned out is at the end, and classify judged
// long sessions on their opening alone when only the start was kept.
function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  const head = Math.floor(n / 2);
  return `${s.slice(0, head)}\n…[${s.length - n} chars cut]…\n${s.slice(s.length - (n - head))}`;
}
