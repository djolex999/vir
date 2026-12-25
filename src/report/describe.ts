// A report is made to be shown to other people, and sessions hold anything:
// keys, customer names, other clients' paths. Removing what looks private kept
// missing things, so this works the other way round. Text comes out only as a
// message known to be safe, or as words from a fixed list. All else is "…".

const HIDDEN = "…";
// No message needs more, and it bounds the work on a huge line.
const MAX_INPUT = 1_000;
const MAX_WORDS = 24;

// A name in an error can be anyone's, so it is shown only when it is one of
// these or something the project itself declares.
const COMMANDS = new Set(
  `ack ansible apt apt-get awk aws az bash bat biome brew bun bundle bunx cargo cat clang cmake composer conda convert corepack curl cwebp dart deno diff docker docker-compose dotnet
  esbuild eslint exiftool fd ffmpeg ffprobe find firebase flutter flyctl fzf gawk gcc gcloud gem gh git glab go gradle grep gsed gtimeout gunzip gzip helm heroku htop identify
  java javac jest jq just kotlin kubectl less locale lsof lua magick make mix mongo mongosh mvn mypy mysql nc netlify next nginx nmap node nodemon npm npx nvm openssl
  pandoc parallel patch pdftoppm pdftotext perl php pip pip3 pipx playwright pnpm podman poetry prettier prisma psql pyenv pytest python python2 python3 qpdf railway rbenv realpath redis-cli rg rsync ruby ruff rustc rustup
  sed shasum shellcheck sqlite3 ssh stripe supabase swift tar terraform tesseract timeout tmux tree ts-node tsc tsx turbo typst unzip uv uvx vercel vim vite vitest watch watchman webpack wget wrangler xargs xcodebuild xcrun xmllint yarn yq zip zstd`.split(/\s+/),
);
const PACKAGES = new Set(
  "anthropic boto3 bs4 cv2 django dotenv fastapi flask httpx jinja2 lxml markdown matplotlib numpy openai openpyxl pandas PIL playwright psycopg2 pydantic pypdf pytest reportlab requests scipy setuptools sklearn sqlalchemy tomllib torch tqdm typer uvicorn weasyprint yaml".split(" "),
);

type Named = (name: string | undefined) => string;
type Known = [RegExp, (m: RegExpMatchArray, named: Named) => string];

// Only a shell says "command not found" this way: "customer x: not found"
// is somebody's own message.
const SHELL = String.raw`^(?:\(eval\)|-?(?:[/\w]*/)?(?:ba|z|da)?sh)(?::(?: line)? ?\d+)?: `;

const KNOWN: Known[] = [
  [new RegExp(String.raw`${SHELL}={2,} not found$`), () => "== not found, as a shell command"],
  [new RegExp(String.raw`${SHELL}command not found: (\S+)$`), (m, named) => `command not found: ${named(m[1])}`],
  [new RegExp(String.raw`${SHELL}(\S+): (?:command )?not found$`), (m, named) => `command not found: ${named(m[1])}`],
  [/^(\S+) is not installed\b/, (m, named) => `${named(m[1])} is not installed`],
  [/\bCannot find (?:module|package) '([^']*)'/, (m, named) => `Cannot find module '${named(m[1])}'`],
  [/\bNo module named '?([\w.]+)/, (m, named) => `No module named ${named(m[1])}`],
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

// declared: package names from the project's own package.json files.
export function describeError(line: string, declared: ReadonlySet<string> = new Set()): string | null {
  const named: Named = (name) => (name !== undefined && (COMMANDS.has(name) || PACKAGES.has(name) || declared.has(name)) ? name : HIDDEN);
  const text = line.slice(0, MAX_INPUT);
  for (const [re, show] of KNOWN) {
    const m = text.match(re);
    if (m !== null) return show(m, named);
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
