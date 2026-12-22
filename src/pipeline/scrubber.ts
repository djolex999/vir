import { homedir } from "node:os";
import { basename } from "node:path";

const HOME = homedir();

// Where a key may start. Never mid-word ("risk-ant-…" must not redact), except
// right after a JSON-escaped newline or tab: tool inputs are JSON.stringify'd
// before they get here, so `\n` is a backslash and an "n" touching the key.
const START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;
const key = (body: string): RegExp => new RegExp(START + body, "g");

// A quote as it appears in plain text or inside a JSON string.
const Q = String.raw`(?:\\?["'])`;
const SECRET_CHARS = "[A-Za-z0-9+/=_.~!@#%^&*-]";
// Values that only point at a secret: `process.env.X`, `import.meta.env.X`,
// another constant's name, or the next empty line's name in `A_KEY= B_KEY=`.
const NOT_A_SECRET = /^(?:process\.|import\.|env\.|[A-Z][A-Z_]*(?:=|$))/;

const PATTERNS: Array<{ re: RegExp; replace: string | ((...m: string[]) => string) }> = [
  // PEM private keys. The second form is a key cut off before its END line.
  {
    re: /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY-----(?:(?!-----BEGIN)[\s\S]){1,8000}?-----END [A-Z0-9 ]{0,30}PRIVATE KEY-----/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  {
    re: /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY-----(?:(?:\\[nr]|\s)+[A-Za-z0-9+/=]{16,})+/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  { re: key("sk-ant-[A-Za-z0-9_-]{20,}"), replace: "[REDACTED_ANTHROPIC_KEY]" },
  // "risk-management-strategy-2026-plan" must survive, hence START.
  { re: key("sk-(?:proj-)?[A-Za-z0-9_-]{20,}"), replace: "[REDACTED_OPENAI_KEY]" },
  // Generic bearer tokens. Case-sensitive (prose "the bearer of bad news"
  // must survive; real headers use capital B) and same-line only (\s+ would
  // eat the first word of the line after a trailing "Bearer").
  { re: key(String.raw`Bearer[ \t]+[A-Za-z0-9_\-.=+/~]+`), replace: "Bearer [REDACTED_TOKEN]" },
  { re: key("(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})"), replace: "[REDACTED_GH_TOKEN]" },
  { re: key(String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}\b`), replace: "[REDACTED_AWS_KEY]" },
  { re: key("(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}"), replace: "[REDACTED_STRIPE_KEY]" },
  { re: key("AIza[A-Za-z0-9_-]{30,}"), replace: "[REDACTED_GOOGLE_KEY]" },
  { re: key("npm_[A-Za-z0-9]{30,}"), replace: "[REDACTED_NPM_TOKEN]" },
  { re: key("xox[abeoprs]-[A-Za-z0-9-]{20,}"), replace: "[REDACTED_SLACK_TOKEN]" },
  {
    re: key(String.raw`eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`),
    replace: "[REDACTED_JWT]",
  },
  // scheme://user:password@host. Templates (${user}:${pass}) stay.
  {
    re: /(:\/\/)[^\s:/@"'`${}<>\\]{0,100}:[^\s/@"'`${}<>\\]{1,200}@/g,
    replace: "$1[REDACTED_CREDENTIALS]@",
  },
  // NAME_API_KEY=value, "DB_PASSWORD": "value". Upper-case names only, so code
  // like `const token = getToken()` is left alone. The lookahead + \3 matches
  // the value atomically, so a call (`readApiKey(cfg)`) can't half-match.
  {
    re: new RegExp(
      `(API_?KEY|ACCESS_KEY|PRIVATE_KEY|SECRET|TOKEN|PASSWORD|PASSWD)((?:_[A-Z0-9_]{1,40})?${Q}?[ \\t]*[=:][ \\t]*${Q}?)(?=(${SECRET_CHARS}{8,}))\\3(?!\\()`,
      "g",
    ),
    replace: (m, name, sep, value) =>
      NOT_A_SECRET.test(value ?? "") ? m : `${name}${sep}[REDACTED_SECRET]`,
  },
  // apiKey: "value" in code or JSON: any case, but only a quoted value that
  // holds a digit, so labels and type names survive.
  {
    re: new RegExp(
      `(api[_-]?key|access[_-]?key|secret|token|password|passwd)(${Q}?[ \\t]*[=:][ \\t]*${Q})(?=${SECRET_CHARS}{0,200}[0-9])${SECRET_CHARS}{12,}(?=\\\\?["'])`,
      "gi",
    ),
    replace: "$1$2[REDACTED_SECRET]",
  },
  // Email addresses
  {
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: "[REDACTED_EMAIL]",
  },
];

export function scrub(input: string): string {
  let out = input;
  for (const { re, replace } of PATTERNS) {
    if (typeof replace === "string") {
      out = out.replace(re, replace);
    } else {
      out = out.replace(re, replace);
    }
  }
  out = normalizePaths(out);
  return out;
}

function normalizePaths(input: string): string {
  // Replace user home prefix
  const homeRe = new RegExp(escapeRegex(HOME), "g");
  let out = input.replace(homeRe, "~");

  // Replace other users' home paths with ~/<basename>: macOS /Users/<name>/...
  // and Linux /home/<name>/... alike (the old rule covered macOS only).
  // Conservative: only home-rooted paths, so /usr/bin/node etc. stay intact.
  out = out.replace(
    /\/(?:Users|home)\/[^\s"'`)\]\/]+(?:\/[^\s"'`)\]]+)?/g,
    (m) => `~/${basename(m)}`,
  );
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
