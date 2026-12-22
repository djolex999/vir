import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
// Default import: a named import of zstdDecompressSync fails to load on Node 20.
import zlib from "node:zlib";

// Codex writes `X.jsonl`, compresses it to `X.jsonl.zst` once it goes cold, and
// restores `X.jsonl` when the thread is resumed (seen on codex-cli 0.160.1).
// vir names the session `X.jsonl` in every state, so its DB row, session id and
// content hash survive the switch. Only this file knows which form is on disk.
export const ZST = ".zst";

// Node 22.15+ / 23.8+.
export const zstdSupported = typeof zlib.zstdDecompressSync === "function";

// The file to open for a session path.
export function transcriptFile(path: string): string {
  return !existsSync(path) && existsSync(path + ZST) ? path + ZST : path;
}

export function transcriptReadable(path: string, supported: boolean = zstdSupported): boolean {
  return existsSync(path) || (supported && existsSync(path + ZST));
}

export function readTranscript(path: string): Buffer {
  const file = transcriptFile(path);
  const raw = readFileSync(file);
  if (!file.endsWith(ZST)) return raw;
  // The default 16 KB chunk makes large rollouts several times slower.
  const out = zlib.zstdDecompressSync(raw, { chunkSize: 1024 * 1024 });
  // Node 22 returns what it could read of a truncated file instead of throwing.
  if (out.length === 0 || out.length < declaredSize(raw)) throw new Error(`truncated zstd file: ${file}`);
  return out;
}

// The start of a compressed transcript, without decompressing the rest.
export function readZstHead(file: string): Buffer {
  const buf = Buffer.alloc(1024 * 1024);
  const fd = openSync(file, "r");
  let n: number;
  try {
    n = readSync(fd, buf, 0, buf.length, 0);
  } finally {
    closeSync(fd);
  }
  // e_continue: the input is cut on purpose, return what it holds.
  return zlib.zstdDecompressSync(buf.subarray(0, n), {
    finishFlush: zlib.constants.ZSTD_e_continue,
  });
}

// Decompressed size from the zstd frame header (RFC 8878 §3.1.1.1); 0 when the
// writer left it out. Codex always sets it.
function declaredSize(raw: Buffer): number {
  const descriptor = raw.readUInt8(4);
  const singleSegment = (descriptor >> 5) & 1;
  const at = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]!;
  switch (descriptor >> 6) {
    case 0:
      return singleSegment ? raw.readUInt8(at) : 0;
    case 1:
      return raw.readUInt16LE(at) + 256;
    case 2:
      return raw.readUInt32LE(at);
    default:
      return Number(raw.readBigUInt64LE(at));
  }
}

// What an older Node leaves out of the scan, in words; null when nothing.
export function compressedWarning(
  codexSessionsDir: string | undefined,
  supported: boolean = zstdSupported,
): string | null {
  if (supported || codexSessionsDir === undefined || !existsSync(codexSessionsDir)) return null;
  const n = readdirSync(codexSessionsDir, { recursive: true, encoding: "utf8" }).filter(
    (f) => f.endsWith(`.jsonl${ZST}`) && !existsSync(join(codexSessionsDir, f.slice(0, -ZST.length))),
  ).length;
  if (n === 0) return null;
  return `${n} compressed Codex session${n === 1 ? "" : "s"} can't be read on Node ${process.versions.node}. Use Node 22.15 or newer.`;
}
