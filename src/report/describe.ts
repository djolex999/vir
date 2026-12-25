// A report is made to be shown to other people, and sessions hold anything:
// keys, customer names, other clients' paths. Removing what looks private kept
// missing things, so this works the other way round. Text comes out only as a
// message known to be safe, or as words from a fixed list. All else is "…".

const HIDDEN = "…";
// No message needs more, and it bounds the work on a huge line.
const MAX_INPUT = 1_000;
const MAX_WORDS = 24;

// Names worth showing: a command, a package. Plain letters, so a password typed
// where a command belongs doesn't pass.
const COMMAND = String.raw`[a-z][a-z-]{0,23}\d{0,2}`;
const PACKAGE = String.raw`(?:@[a-z][a-z-]{0,30}\/)?[a-z][a-z.-]{0,40}\d?`;

type Known = [RegExp, (m: RegExpMatchArray) => string];
const KNOWN: Known[] = [
  [new RegExp(String.raw`\bcommand not found: (${COMMAND})$`), (m) => `command not found: ${m[1]}`],
  [new RegExp(String.raw`(?:^|[\s:])(${COMMAND}): (?:command )?not found$`), (m) => `command not found: ${m[1]}`],
  [/\bcommand not found\b/, () => "command not found"],
  [/(?:^|\s)={2,} not found$/, () => "== not found, as a shell command"],
  [new RegExp(String.raw`^(${COMMAND}) is not installed\b`), (m) => `${m[1]} is not installed`],
  [new RegExp(String.raw`\bCannot find (?:module|package) '(${PACKAGE})'`), (m) => `Cannot find module '${m[1]}'`],
  [/\bCannot find (?:module|package) /, () => `Cannot find module '${HIDDEN}'`],
  [/\bNo module named '?([a-z][a-z_]{0,30})\b(?!\d)/, (m) => `No module named ${m[1]}`],
  [/\bnode_modules\b.*\bNo such file or directory\b/, () => "node_modules: No such file or directory"],
  [/\bUnsupported engine: wanted: \{"node":"([\d.x^>=<~| ]{1,20})"/, (m) => `Unsupported engine: the project wants node ${m[1]}`],
  [/\bno matches found: /, () => "no matches found, for a * the shell tried to expand"],
  [/\bunmatched ["'`]/, () => "unmatched quote in a shell command"],
  [/^npm (?:error|ERR!) code (E[A-Z]{3,12}|E\d{3})\b/, (m) => `npm error code ${m[1]}`],
  [/\bAuto merge is not allowed for this repository\b/, () => "Auto merge is not allowed for this repository"],
  [/\bEADDRINUSE\b.*:(\d{2,5})\b/, (m) => `Port ${m[1]} is already in use`],
  [/^fatal: not a git repository\b/, () => "fatal: not a git repository"],
  [/^(PreToolUse|PostToolUse|UserPromptSubmit|SessionStart|Stop)\b.{0,60}\bhook error\b/, (m) => `${m[1]} hook error`],
  [/\bJavaScript heap out of memory\b/, () => "JavaScript heap out of memory"],
];

// How an agent looks around: it tries a path and moves on.
const LOOKING = /\bno such file or directory\b|^File does not exist\b/i;

const EXCEPTIONS = new Set(
  "ArithmeticError AssertionError AttributeError ConnectionError EOFError FileExistsError FileNotFoundError ImportError IndentationError IndexError KeyError MemoryError ModuleNotFoundError NameError NotImplementedError OSError OverflowError PermissionError RecursionError RuntimeError StopIteration SyntaxError TimeoutError TypeError UnicodeDecodeError UnicodeEncodeError ValueError ZeroDivisionError ReferenceError RangeError".split(" "),
);

// Words errors are made of. No names, and nothing that identifies anyone.
export const WORDS = new Set(
  `a about access account action active address after again all allowed already also an and any api app are argument arguments as at authentication authorization available
  bad be because been before being blocked body branch browser build but by cache call called can can't cancelled cannot certificate change changes check clean clone closed code column command commit commits config configuration conflict connect connected connection constraint container content could couldn't create created credentials current customer
  database date default denied dependency deploy did didn't different directory disabled disk do does doesn't domain don't duplicate during
  either empty enabled end endpoint engine entry environment error errors exceeded exist exists exit expected expired export extension external
  failed failure fatal fetch field file files find first flag folder for forbidden format found from function
  get git given had has have header here host id import in index input inside install installed instead internal invalid is isn't it its
  json key large last length library limit line link list load loaded local lock locked login long
  main make many match matching maximum memory merge message method migration minimum missing mode module more must
  name named network new next no node not nothing null number object of off old on one only open operation option or order other out output outside
  package page parameter parent parse password path pending permission permissions please policy port process production project property protected pull push
  query quota range rate reach reached read ready redirect reference refused rejected remote remove repository request required resolve resource response result retry returned review role row rule run running runtime
  same schema script secret server service session set shell should size socket source space specified stack start started state status stop stopped storage string such support supported symbol syntax system
  tab table target test than that the there this time timed timeout to token too tool tools try type types
  unable undefined unexpected unique unknown unsupported until update upload url usage used user username using
  valid value values variable version wait waiting was web were when while with without worker would write wrong yet`.split(/\s+/),
);

// "Error: duplicate entry … for key …", or null when too little is left to mean
// anything.
function generalWords(line: string): string | null {
  const tokens = line.split(/\s+/).filter((t) => t !== "").slice(0, MAX_WORDS);
  const exception = tokens[0]?.replace(/:$/, "");
  if (exception !== undefined && EXCEPTIONS.has(exception)) return exception;
  const words = tokens.map((t) => {
    const word = t.replace(/^\(/, "").replace(/[.,:;!?)]+$/, "").toLowerCase();
    return WORDS.has(word) ? word : HIDDEN;
  });
  const kept = words.filter((w) => w !== HIDDEN).length;
  if (kept < 3 || kept * 2 < words.length) return null;
  const text = words.filter((w, i) => w !== HIDDEN || words[i - 1] !== HIDDEN).join(" ");
  const said = text.replace(/^error /, "Error: ");
  return said.charAt(0).toUpperCase() + said.slice(1);
}

export function describeError(line: string): string | null {
  const text = line.slice(0, MAX_INPUT);
  for (const [re, show] of KNOWN) {
    const m = text.match(re);
    if (m !== null) return show(m);
  }
  return LOOKING.test(text) ? null : generalWords(text);
}

const BUILT_IN = new Set(
  "Agent AskUserQuestion Bash BashOutput Edit EnterPlanMode EnterWorktree ExitPlanMode ExitWorktree Glob Grep KillShell LSP Monitor MultiEdit NotebookEdit Read Skill Task TodoWrite ToolSearch WebFetch WebSearch Workflow Write".split(" "),
);

// A connected tool is named after its server, which can be a client's.
export function toolLabel(name: string): string {
  if (BUILT_IN.has(name)) return name;
  if (name.startsWith("mcp__ccd_pr__")) return "Claude app, pull requests";
  return name.startsWith("mcp__") ? "a connected tool" : "another tool";
}

// Something the project's own docs name: a file, a script, a package. Shown as
// written when it can't hold a value, an address or a key.
export function safeReference(text: string): string {
  const plain = /^[\w./:*()<>[\]"' -]{1,120}=?$/.test(text.replace(/(^|\s)@/g, "$1")) && !/^[/~]|:\/\//.test(text);
  const opaque = text.split(/[\s/."'():]+/).some((p) => p.length >= 16 && /\d/.test(p) && /[A-Za-z]/.test(p));
  return plain && !opaque ? text : HIDDEN;
}
