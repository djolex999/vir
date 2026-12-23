export interface TranscriptLine {
  type?: string;
  role?: string;
  content?: unknown;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
  };
  toolUseResult?: unknown;
  [key: string]: unknown;
}

export interface ParsedSession {
  path: string;
  hash: string;
  sessionId: string;
  projectSlug: string;
  startedAt: string | null;
  endedAt: string | null;
  lineCount: number;
  toolCallCount: number;
  filesTouched: string[];
  assistantText: string;
  userText: string;
  rawSummary: string;
  // Chronological prose + tool blocks ([tool_use:…] / [tool_result:…]) for the
  // distill stage. Prose-only fields above feed classification + the heuristic
  // filter, so tool noise stays out of them.
  transcriptText: string;
  // True when any line carries isSidechain: true — an agent-internal
  // (subagent/workflow) transcript. Content-level backstop for the
  // structural transcript-category filter.
  isSidechain: boolean;
  // Launch signature: the first user line's entrypoint (e.g. "sdk-py" for
  // SDK-launched harness agents, "cli"/"claude-desktop" for human sessions).
  // Content-level backstop for the agent-transcript filter.
  entrypoint: string | null;
  // Every git branch the session's lines were recorded on, in first-seen order
  // (a session can switch branches). Kept because it cannot be recovered later:
  // Claude Code deletes transcripts after ~30 days (Codex keeps them, but a
  // thread can be deleted). Nothing reads it yet — a
  // future check can flag notes whose branch never merged.
  branches: string[];
  // Every model that wrote an assistant line, most lines first. Same reason as
  // branches: the transcript is the only record of it, and a lesson learned
  // under one model may not hold under another. Absent = unknown (rewrite-only
  // passes, Codex).
  // shortcut: Claude Code only; read Codex turn_context.payload.model once a
  // real rollout is available to test against.
  models?: string[];
  // The agent that wrote the transcript, as the prompts name it. Absent =
  // "Claude Code", so Claude prompts stay byte-identical to the evaluated text.
  agentLabel?: string;
}

export type Category = "pattern" | "gotcha" | "decision" | "tool";

export interface Classification {
  category: Category;
  topic: string;
  project: string;
  confidence: number;
  // Distinct topics/threads the model found in the session. A diagnostic signal
  // surfacing multi-theme dilution (a grab-bag session names only one in `topic`)
  // — written to note frontmatter, not used by retrieval. Empty when none.
  themes: string[];

  // Set only when the model's response could not be parsed at all. Without it
  // a formatting glitch is indistinguishable from a genuine confidence-0
  // verdict — and the two deserve opposite treatment: one is transient and
  // must stay retryable, the other is an answer.
  unparsed?: true;

  // Set only when the model judged that the session holds nothing worth a
  // note: its reason. `confidence` never decides this.
  notKept?: string;
}

export interface DistilledNote {
  classification: Classification;
  markdown: string;
  // One-line rule for CLAUDE.md, gotchas only. Null when not asked for, when
  // the call failed, or on notes distilled before it existed.
  lesson?: string | null;
}

// The distiller's other answer: the session holds nothing worth a note, and why.
export interface NotKept {
  notKept: string;
}
