import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionChecks } from "../../diagnostics/doctor.js";
import { compressedWarning, transcriptFile, transcriptReadable, zstdSupported } from "../../pipeline/transcriptFile.js";
import { StateDb } from "../../state/db.js";
import { createClaudeCodeSource } from "../claudeCode.js";
import { createCodexSource } from "./source.js";

// Codex writes `rollout-….jsonl`, and a background worker later replaces it
// with `rollout-….jsonl.zst` (same mtime). Resuming the thread restores the
// plain file. vir calls the session `….jsonl` in every state.

const NAME = "2026/10/05/rollout-2026-10-05T03-20-17-01a109a5-b7d8-7e43-b29b-b93c8c8d2b41.jsonl";

let dir: string;
let root: string;
let plain: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vir-codex-zst-"));
  root = join(dir, "sessions");
  plain = join(root, NAME);
  mkdirSync(dirname(plain), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(reply = "done"): string {
  const message = (role: string, text: string) => ({
    timestamp: "2026-10-05T03:20:18Z",
    type: "response_item",
    payload: { type: "message", role, content: [{ type: "text", text }] },
  });
  return (
    [
      {
        timestamp: "2026-10-05T03:20:17Z",
        type: "session_meta",
        payload: { cwd: "/h/projects/growthq", originator: "codex_exec", source: "exec" },
      },
      message("user", "fix the login bug — čćžšđ"),
      message("assistant", reply),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n"
  );
}

describe.skipIf(!zstdSupported)("compressed Codex rollouts", () => {
  // Random text so the compressed bytes span several blocks.
  const longReply = Array.from({ length: 40_000 }, () => Math.random().toString(36)).join(" ");
  const compress = (text: string): Buffer => zlib.zstdCompressSync(Buffer.from(text));

  it("a .jsonl.zst reads exactly like the plain file did", () => {
    const src = () => createCodexSource(root, { home: "/h" });
    const read = () => {
      const s = src();
      const found = s.scan();
      return {
        found,
        project: s.projectName(plain),
        entrypoint: s.agentEntrypoint(plain),
        parsed: s.parse(plain, found[0]?.hash ?? ""),
      };
    };
    writeFileSync(plain, transcript());
    const before = read();
    rmSync(plain);
    writeFileSync(`${plain}.zst`, compress(transcript()));

    expect(before.found).toHaveLength(1);
    expect(before.project).toBe("growthq");
    expect(before.parsed.userText).toContain("čćžšđ");
    expect(read()).toEqual(before);
  });

  it("a distilled session stays processed after compression, and re-enters only when it grows", () => {
    const db = new StateDb(join(dir, "vir.db"));
    const processed = (): boolean[] => createCodexSource(root).scan().map((s) => db.isProcessed(s.path, s.hash));
    writeFileSync(plain, transcript());
    for (const s of createCodexSource(root).scan()) {
      db.record({ path: s.path, hash: s.hash, skipped: false, notePaths: [] });
    }
    rmSync(plain);
    writeFileSync(`${plain}.zst`, compress(transcript()));
    expect(processed()).toEqual([true]);

    rmSync(`${plain}.zst`);
    writeFileSync(plain, transcript() + transcript("more"));
    expect(processed()).toEqual([false]);
    db.close();
  });

  it("both forms on disk count once, and the plain file wins", () => {
    writeFileSync(`${plain}.zst`, compress(transcript()));
    writeFileSync(plain, transcript("newer"));
    const src = createCodexSource(root);
    expect(src.scan().map((s) => s.path)).toEqual([plain]);
    expect(src.parse(plain, "h").assistantText).toBe("newer");
    expect(sessionChecks({ codexSessionsDir: root })[0]?.detail).toBe("1 JSONL files found");
  });

  it("garbage, empty and truncated files are skipped; the rest still scan", () => {
    const at = (n: string): string => join(root, `rollout-${n}.jsonl.zst`);
    const whole = compress(transcript(longReply));
    writeFileSync(at("garbage"), "not zstd");
    writeFileSync(at("empty"), "");
    writeFileSync(at("header-only"), whole.subarray(0, 5));
    // Node 22 returns the readable half of this one instead of throwing.
    writeFileSync(at("truncated"), whole.subarray(0, whole.length >> 1));
    writeFileSync(at("whole"), whole);
    writeFileSync(`${plain}.zst`, compress(transcript()));
    expect(createCodexSource(root).scan().map((s) => s.path).sort()).toEqual(
      [plain, join(root, "rollout-whole.jsonl")].sort(),
    );
  });

  it("an unhashed scan finds the same files and sizes from the header alone", () => {
    const locked = join(root, "rollout-locked.jsonl.zst");
    writeFileSync(locked, compress(transcript()));
    chmodSync(locked, 0o000);
    writeFileSync(join(root, "rollout-garbage.jsonl.zst"), "not zstd at all");
    writeFileSync(join(root, "rollout-empty.jsonl.zst"), "");
    writeFileSync(join(root, "rollout-long.jsonl.zst"), compress(transcript(longReply)));
    writeFileSync(join(root, "rollout-tiny.jsonl.zst"), compress("{}\n")); // 1-byte size field
    writeFileSync(join(root, "rollout-both.jsonl.zst"), compress(transcript()));
    writeFileSync(join(root, "rollout-both.jsonl"), transcript("newer"));
    writeFileSync(`${plain}.zst`, compress(transcript())); // 2-byte size field

    const src = createCodexSource(root);
    const hashed = src.scan();
    const decompress = vi.spyOn(zlib, "zstdDecompressSync");
    const unhashed = src.scan({ hash: false });
    expect(decompress).not.toHaveBeenCalled();
    decompress.mockRestore();

    expect(hashed).toHaveLength(4);
    expect(unhashed).toEqual(hashed.map((s) => ({ ...s, hash: "" })));
    expect(hashed.find((s) => s.path === plain)?.size).toBe(Buffer.byteLength(transcript()));
  });

  it("the meta line of a large file is read without needing the whole file", () => {
    const whole = compress(transcript(longReply));
    writeFileSync(`${plain}.zst`, whole.subarray(0, whole.length >> 1));
    expect(createCodexSource(root, { home: "/h" }).projectName(plain)).toBe("growthq");
  });

  it("transcriptFile and transcriptReadable find the compressed file", () => {
    expect(transcriptReadable(plain)).toBe(false);
    writeFileSync(`${plain}.zst`, compress(transcript()));
    expect(transcriptFile(plain)).toBe(`${plain}.zst`);
    expect(transcriptReadable(plain)).toBe(true);
    writeFileSync(plain, transcript());
    expect(transcriptFile(plain)).toBe(plain);
  });

  it("Claude Code sources keep ignoring .zst files", () => {
    writeFileSync(`${plain}.zst`, compress(transcript()));
    expect(createClaudeCodeSource(root).scan()).toEqual([]);
  });
});

describe("Node without built-in zstd", () => {
  it("names the count and the Node version needed; a plain twin is not counted", () => {
    writeFileSync(`${plain}.zst`, "x");
    writeFileSync(join(root, "rollout-b.jsonl.zst"), "x");
    writeFileSync(join(root, "rollout-b.jsonl"), transcript());
    const msg = compressedWarning(root, false);
    expect(msg).toContain("1 compressed Codex session ");
    expect(msg).toContain("Node 22.15");
    expect(transcriptReadable(plain, false)).toBe(false);
    expect(sessionChecks({ codexSessionsDir: root }, false)[0]).toMatchObject({
      status: "warn",
      label: "Codex sessions",
      detail: msg,
    });
  });

  it("says nothing when zstd is available, nothing is compressed, or Codex is not set up", () => {
    writeFileSync(plain, transcript());
    expect(compressedWarning(root, false)).toBeNull();
    writeFileSync(join(root, "rollout-b.jsonl.zst"), "x");
    expect(compressedWarning(root, true)).toBeNull();
    expect(compressedWarning(undefined, false)).toBeNull();
    expect(compressedWarning("/nope/codex", false)).toBeNull();
  });
});
