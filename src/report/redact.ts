import { scrub } from "../pipeline/scrubber.js";

// A report is made to be shown to other people, so text from sessions and docs
// is cleaned harder than for notes. It will hide some harmless text: that is
// the cheaper mistake here. Applied once, where data is gathered, so the page
// and the JSON can't differ.

// Nothing longer is ever shown, and the scrubber is slow on huge lines.
const MAX_INPUT = 2_000;

const HIDDEN = "[REDACTED]";
const RULES: Array<[RegExp, string]> = [
  [/\b(authorization["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, `$1${HIDDEN}`],
  [
    /([\w-]*(?:token|secret|passw(?:or)?d|pwd|api[-_]?key|session[-_]?id|signature|credential)[\w-]*["']?\s*[=:]\s*["']?)[^\s"'&,;]{6,}/gi,
    `$1${HIDDEN}`,
  ],
  // Temp folders name other projects (Claude Code encodes the path into them).
  [/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s'":)]+/g, "<temp file>"],
  [/\/(?:Users|home)\/[^/\s'":)]+/g, "~"],
  // Outside this project only the file name is anyone's business.
  [/~\/(?:[^/\s'":)]+\/)+([^/\s'":)]+)/g, "~/…/$1"],
  [/\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, HIDDEN],
  // 32 or more characters with letters and digits: a key, a hash or an id.
  [/(?<![\w/.-])(?=[\w+=-]*\d)(?=[\w+=-]*[A-Za-z])[\w+=-]{32,}/g, HIDDEN],
  // Phone and card numbers: nine digits or more, spaced or not.
  [/(?<![\w.])\+?\d(?:[ ()-]{0,2}\d){8,}(?!\w)/g, HIDDEN],
];

export function redact(text: string): string {
  return RULES.reduce((s, [re, to]) => s.replace(re, to), scrub(text.slice(0, MAX_INPUT)));
}
