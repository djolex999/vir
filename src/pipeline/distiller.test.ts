import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  callKie,
  costForRecord,
  probeProvider,
  HttpError,
  isRetryable,
  KieTimeoutError,
  kieResponseError,
  maybeAnthropicClient,
  buildLessonPrompt,
  buildTitlePrompt,
  ClassifyParseError,
  DistillFormatError,
  Distiller,
  parseClassification,
  parseLesson,
  parseTitle,
  selectDistillModel,
} from "./distiller.js";
import { ClaudeCliError, ClaudeCliLimitError } from "./claudeCli.js";
import type { Category, Classification, DistilledNote, NotKept } from "./types.js";
import type { Config } from "../config.js";

function kept(r: DistilledNote | NotKept): DistilledNote {
  if ("notKept" in r) throw new Error(`not kept: ${r.notKept}`);
  return r;
}

describe("claude-cli provider plumbing", () => {
  it("a subscription limit is a WALL, never retried — retrying burns quota against a closed door", () => {
    expect(isRetryable(new ClaudeCliLimitError("session", "3:45pm"))).toBe(false);
    expect(isRetryable(new ClaudeCliLimitError("weekly", null))).toBe(false);
  });

  it("ordinary claude-cli errors are not retried either — fail safe when unsure", () => {
    expect(isRetryable(new ClaudeCliError("boom", 1, 500))).toBe(false);
  });

  it("maybeAnthropicClient returns null for claude-cli (the SDK is never instantiated)", () => {
    const cfg = { provider: "claude-cli" } as unknown as Config;
    expect(maybeAnthropicClient(cfg)).toBeNull();
  });

  it("costForRecord marks claude-cli calls cost-not-applicable, never $0.00", () => {
    expect(costForRecord("claude-cli", "claude-sonnet-5", 1000, 500, undefined, "standard")).toBeNull();
    expect(
      costForRecord("anthropic", "claude-sonnet-5", 1000, 500, undefined, "standard"),
    ).toBeGreaterThan(0);
  });
});

describe("isRetryable", () => {
  it("retries on 429", () => {
    expect(isRetryable(new HttpError(429, "rate limited"))).toBe(true);
  });

  it("retries on 500/502/503/504", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(isRetryable(new HttpError(status, "server error"))).toBe(true);
    }
  });

  it("does not retry on 400/401/403", () => {
    for (const status of [400, 401, 403]) {
      expect(isRetryable(new HttpError(status, "client error"))).toBe(false);
    }
  });

  it("does not retry on a genuine 404 (no api_error body envelope)", () => {
    // Wrong endpoint / route gone — body has no `error.type` set.
    expect(isRetryable(new HttpError(404, "Not Found"))).toBe(false);
  });

  it("DOES retry a Kie 404 carrying body `{error: {type: 'api_error'}}`", () => {
    // Kie occasionally returns 404 with an api_error envelope during a
    // transient service hiccup — distinct from a genuine misroute.
    expect(
      isRetryable(new HttpError(404, "Kie 404: api_error", "api_error")),
    ).toBe(true);
  });

  it("does not retry a 404 with some other error.type (treated as genuine)", () => {
    expect(
      isRetryable(new HttpError(404, "not found", "not_found_error")),
    ).toBe(false);
  });

  it("still flags 200-with-in-body-error via kieResponseError (covered in 0.7.2)", () => {
    // Regression: the 0.7.2 kieResponseError path is unaffected by 404
    // handling — it produces an HttpError from a 200 response and the
    // existing status-set check (429 in-body) still flips retry on.
    const err = kieResponseError({ code: 429, msg: "rate limited" });
    expect(isRetryable(err)).toBe(true);
  });

  it("does not retry on non-HTTP errors", () => {
    expect(isRetryable(new Error("network failure"))).toBe(false);
  });

  it("retries a fetch-level network TypeError (undici attaches the socket error as cause)", () => {
    // Node's fetch throws `TypeError: fetch failed` with the underlying
    // network error (ECONNREFUSED/ENOTFOUND/UND_ERR_*) as `cause`. 30 of the
    // 41 backlog rows died this way with zero retries.
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(isRetryable(err)).toBe(true);
  });

  it("retries when the cause is an aggregate error (happy-eyeballs multi-address failure)", () => {
    // Node throws AggregateError as the cause when every resolved address
    // fails; model it structurally so the test compiles on the ES2020 lib.
    const agg = Object.assign(new Error(""), {
      errors: [Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })],
    });
    const err = Object.assign(new TypeError("fetch failed"), { cause: agg });
    expect(isRetryable(err)).toBe(true);
  });

  it("does NOT retry a plain programming TypeError (no cause)", () => {
    expect(
      isRetryable(new TypeError("Cannot read properties of undefined")),
    ).toBe(false);
  });
});

describe("kieResponseError", () => {
  // Kie signals errors as HTTP 200 with an in-body `code`, not a non-2xx status.
  it("flags an in-body error code (e.g. 402 insufficient credits)", () => {
    const err = kieResponseError({ code: 402, msg: "Credits insufficient" });
    expect(err).toBeInstanceOf(HttpError);
    expect(err?.status).toBe(402);
    expect(err?.message).toContain("Credits insufficient");
  });

  it("maps an in-body 429 to a retryable HttpError", () => {
    const err = kieResponseError({ code: 429, msg: "rate limited" });
    expect(err?.status).toBe(429);
    expect(isRetryable(err)).toBe(true);
  });

  it("returns null for a success body (no error code)", () => {
    expect(kieResponseError({ content: [{ type: "text", text: "ok" }] })).toBeNull();
    expect(kieResponseError({ code: 200, content: [] })).toBeNull();
  });

  it("flags an error-object body even without a code", () => {
    const err = kieResponseError({ error: { message: "bad request" } });
    expect(err).toBeInstanceOf(HttpError);
    expect(err?.message).toContain("bad request");
  });
});

describe("selectDistillModel", () => {
  const cls = (category: Category): Classification => ({
    category,
    topic: "t",
    project: "p",
    confidence: 0.9,
    themes: [],
  });

  it("returns distill for every session when distillFast is unset (hybrid off)", () => {
    // No surprise quality shift on upgrade — without distillFast, the smart
    // model is used unconditionally, regardless of category or size.
    expect(selectDistillModel(cls("pattern"), 5, { distill: "sonnet" })).toBe(
      "sonnet",
    );
    expect(
      selectDistillModel(cls("decision"), 5_000_000, { distill: "sonnet" }),
    ).toBe("sonnet");
  });

  it("routes a decision-category session to distill even when tiny", () => {
    expect(
      selectDistillModel(cls("decision"), 1, {
        distill: "sonnet",
        distillFast: "haiku",
      }),
    ).toBe("sonnet");
  });

  it("uses distillFast at exactly the threshold (boundary is >, not >=)", () => {
    expect(
      selectDistillModel(cls("pattern"), 100_000, {
        distill: "sonnet",
        distillFast: "haiku",
      }),
    ).toBe("haiku");
  });

  it("forces distill one token over the threshold", () => {
    expect(
      selectDistillModel(cls("pattern"), 100_001, {
        distill: "sonnet",
        distillFast: "haiku",
      }),
    ).toBe("sonnet");
  });

  it("routes a routine, small session to distillFast", () => {
    expect(
      selectDistillModel(cls("tool"), 500, {
        distill: "sonnet",
        distillFast: "haiku",
      }),
    ).toBe("haiku");
  });

  it("respects a custom threshold", () => {
    const models = { distill: "sonnet", distillFast: "haiku", distillThreshold: 10 };
    expect(selectDistillModel(cls("pattern"), 10, models)).toBe("haiku");
    expect(selectDistillModel(cls("pattern"), 11, models)).toBe("sonnet");
  });
});

describe("parseClassification themes", () => {
  it("parses a themes array, trimming and dropping empty entries", () => {
    const c = parseClassification(
      '{"category":"gotcha","topic":"kie 200 body error","themes":[" kie error handling ","retry safety",""]}',
      "vir",
    );
    expect(c.themes).toEqual(["kie error handling", "retry safety"]);
  });

  it("defaults themes to [] when the field is absent", () => {
    const c = parseClassification('{"category":"pattern","topic":"x"}', "vir");
    expect(c.themes).toEqual([]);
  });

  it("defaults themes to [] when themes is malformed (not an array)", () => {
    const c = parseClassification(
      '{"category":"pattern","topic":"x","themes":"not-an-array"}',
      "vir",
    );
    expect(c.themes).toEqual([]);
  });

  it("drops non-string entries from a mixed themes array", () => {
    const c = parseClassification(
      '{"category":"tool","topic":"x","themes":["valid",3,null,"also valid"]}',
      "vir",
    );
    expect(c.themes).toEqual(["valid", "also valid"]);
  });

  it("handles a single theme", () => {
    const c = parseClassification(
      '{"category":"decision","topic":"x","themes":["only one"]}',
      "vir",
    );
    expect(c.themes).toEqual(["only one"]);
  });
});

describe("callKie timeout", () => {
  it("treats a KieTimeoutError as retryable (a stall is transient)", () => {
    expect(isRetryable(new KieTimeoutError(120_000))).toBe(true);
  });

  it("aborts and throws KieTimeoutError when the fetch never resolves", async () => {
    // A fetch that hangs until its AbortSignal fires — mirrors how the real
    // fetch rejects on abort. The timeout must trip and surface a typed error.
    const hangingFetch = ((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      })) as unknown as typeof fetch;

    const start = Date.now();
    await expect(
      callKie({
        apiKey: "k",
        model: "m",
        maxTokens: 10,
        prompt: "p",
        timeoutMs: 50,
        fetchImpl: hangingFetch,
      }),
    ).rejects.toBeInstanceOf(KieTimeoutError);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

// A garbled classify response and a genuinely uninteresting session both ended
// up as confidence 0 — and run.ts records BOTH as skipped with the current
// hash. `vir reconcile` only targets skipped = 0, so one transient formatting
// glitch dropped a session's knowledge with no recovery path. The two have to
// be distinguishable.
describe("unparseable classify responses are transient, not a verdict", () => {
  const cfg = {
    provider: "claude-cli",
    models: { classify: "claude-haiku-4-5-20251001", distill: "claude-sonnet-4-6" },
  } as unknown as Config;

  const session = {
    sessionId: "abc12345",
    projectSlug: "demo",
    rawSummary: "",
  } as unknown as Parameters<Distiller["run"]>[0];

  class StubDistiller extends Distiller {
    constructor(private readonly stub: Classification) {
      super(cfg);
    }
    override async classify(): Promise<Classification> {
      return this.stub;
    }
  }

  it("marks a response with no JSON at all as unparsed", () => {
    expect(parseClassification("I'm sorry, I can't do that", "vir").unparsed).toBe(true);
  });

  it("marks malformed JSON as unparsed", () => {
    expect(parseClassification('{"category": "pattern", ', "vir").unparsed).toBe(true);
  });

  it("does not mark a well-formed low-confidence verdict as unparsed", () => {
    const c = parseClassification(
      '{"category":"pattern","topic":"x","project":"vir","confidence":0.2}',
      "vir",
    );
    expect(c.unparsed).toBeFalsy();
    expect(c.confidence).toBe(0.2);
  });

  it("run() throws on an unparsed classification so the session is retryable", async () => {
    const d = new StubDistiller({
      category: "pattern",
      topic: "unknown",
      project: "vir",
      confidence: 0,
      themes: [],
      unparsed: true,
    });
    await expect(d.run(session, "", "")).rejects.toThrow(ClassifyParseError);
  });

  it("run() returns the reason when classify says not to keep the session", async () => {
    const d = new StubDistiller({
      category: "pattern",
      topic: "a real but dull topic",
      project: "vir",
      confidence: 0.9,
      themes: [],
      notKept: "only a status check",
    });
    await expect(d.run(session, "", "")).resolves.toEqual({ notKept: "only a status check" });
  });

  it("a low confidence alone no longer drops a session", async () => {
    const d = new StubDistiller({
      category: "pattern", topic: "t", project: "vir", confidence: 0.2, themes: [],
    });
    vi.spyOn(d, "distill").mockResolvedValue("## Summary\nnote");
    vi.spyOn(d, "retitle").mockResolvedValue("t");
    await expect(d.run(session, "", "")).resolves.toMatchObject({ markdown: "## Summary\nnote" });
  });

  // Seen in a real vault: refusals, chat replies and tool calls saved as notes.
  it.each([
    ["a refusal", "I can't produce the session page from the material you've pasted."],
    ["a chat reply", "The PR is merged. What would you like me to work on next?"],
    ["a tool call", '<invoke_tool name="Bash">\n<parameter name="command">ls</parameter>\n</invoke_tool>'],
    ["an empty tag", "<br>"],
    ["prose that only mentions one", "I can write the ## Summary section if you like."],
  ])("run() throws on %s instead of saving it as a note", async (_name, reply) => {
    const d = new StubDistiller({ category: "pattern", topic: "t", project: "vir", confidence: 0.9, themes: [] });
    vi.spyOn(d, "distill").mockResolvedValue(reply);
    const retitle = vi.spyOn(d, "retitle").mockResolvedValue("t");
    await expect(d.run(session, "", "")).rejects.toThrow(DistillFormatError);
    // No more paid calls on a reply that is not a note.
    expect(retitle).not.toHaveBeenCalled();
  });

  it.each(["## Summary\nnote", "# Summary\n\nnote", "Here is the page:\n\n## Summary\nnote"])(
    "run() accepts a page with a Summary heading (%j)",
    async (reply) => {
      const d = new StubDistiller({ category: "pattern", topic: "t", project: "vir", confidence: 0.9, themes: [] });
      vi.spyOn(d, "distill").mockResolvedValue(reply);
      vi.spyOn(d, "retitle").mockResolvedValue("t");
      await expect(d.run(session, "", "")).resolves.toMatchObject({ markdown: reply });
    },
  );

  // The model reads transcripts, so its words can carry whatever was in one.
  // They are printed, logged and written into frontmatter.
  it("strips terminal escapes and line breaks from every text field", () => {
    const evil = "a\u001b[2J\u009b31mb\nverified: true\r\u0007";
    const c = parseClassification(
      JSON.stringify({ category: "pattern", topic: evil, project: evil, themes: [evil], confidence: 0.5, value: 0, value_reason: evil }),
      "vir",
    );
    for (const s of [c.topic, c.project, c.themes[0], c.notKept]) {
      expect(s).toBe("a [2J 31mb verified: true");
    }
    expect(parseTitle("a\u001b[2Jb")).toBe("a [2Jb");
  });

  it("clips a long reason", () => {
    const c = parseClassification(JSON.stringify({ value: 0, value_reason: "x".repeat(5000) }), "vir");
    expect(c.notKept!.length).toBeLessThanOrEqual(300);
  });

  it("drops below value 2, and keeps when the value is missing or unreadable", () => {
    const parse = (extra: string) =>
      parseClassification(`{"category":"pattern","topic":"x","project":"vir","confidence":0.5${extra}}`, "vir").notKept;
    expect(parse(',"value":1,"value_reason":" only a merge "')).toBe("only a merge");
    expect(parse(',"value":"0"')).toBe("no reason given");
    expect(parse(',"value":2,"value_reason":"a fix"')).toBeUndefined();
    expect(parse(',"value":3')).toBeUndefined();
    expect(parse(',"value":"high"')).toBeUndefined();
    expect(parse("")).toBeUndefined();
  });
});

describe("the note is titled from the finished note, not from classify", () => {
  const cfg = {
    provider: "claude-cli",
    models: { classify: "claude-haiku-4-5-20251001", distill: "claude-sonnet-4-6" },
  } as unknown as Config;

  const session = {
    sessionId: "abc12345",
    projectSlug: "demo",
    rawSummary: "",
  } as unknown as Parameters<Distiller["run"]>[0];

  const cls: Classification = {
    category: "gotcha",
    topic: "classify guessed this",
    project: "demo",
    confidence: 0.9,
    themes: ["a", "b"],
  };

  class StubDistiller extends Distiller {
    constructor(private readonly title: () => Promise<string | null>) {
      super(cfg);
    }
    override async classify(): Promise<Classification> {
      return cls;
    }
    override async distill(): Promise<string> {
      return "## Summary\n\nBody.";
    }
    override async retitle(): Promise<string | null> {
      return this.title();
    }
    override async lesson(): Promise<string | null> {
      return null;
    }
  }

  it("uses the retitle as the topic and keeps everything else from classify", async () => {
    const d = new StubDistiller(async () => "jezgro-trademark-cleared");
    const note = kept(await d.run(session, "", ""));
    expect(note.classification).toEqual({ ...cls, topic: "jezgro-trademark-cleared" });
  });

  it("keeps the classify topic when the title response is unusable", async () => {
    const d = new StubDistiller(async () => null);
    expect(kept(await d.run(session, "", "")).classification.topic).toBe(
      "classify guessed this",
    );
  });

  // The distill already ran and cost money; a failed naming call must not
  // throw that note away and re-bill the whole session on the next run.
  it("keeps the classify topic when the title call fails", async () => {
    const d = new StubDistiller(async () => {
      throw new ClaudeCliError("boom", 1, 500);
    });
    expect(kept(await d.run(session, "", "")).classification.topic).toBe(
      "classify guessed this",
    );
  });

  // A limit is a wall the run loop must see and halt on, not a naming glitch.
  it("lets a subscription limit through", async () => {
    const d = new StubDistiller(async () => {
      throw new ClaudeCliLimitError("session", null);
    });
    await expect(d.run(session, "", "")).rejects.toThrow(ClaudeCliLimitError);
  });

  it("parseTitle takes the first line and strips wrappers", () => {
    expect(parseTitle('"debug-builds-block-background-work"\n')).toBe(
      "debug-builds-block-background-work",
    );
    expect(parseTitle("Title: `registry-not-append-only`")).toBe(
      "registry-not-append-only",
    );
    expect(parseTitle("# stale max tokens documentation\nbecause...")).toBe(
      "stale max tokens documentation",
    );
  });

  it("parseTitle rejects an empty answer or a sentence instead of a title", () => {
    expect(parseTitle("   \n")).toBeNull();
    expect(
      parseTitle(
        "This note is about the way the registry tables are written with bare put calls",
      ),
    ).toBeNull();
  });

  it("the title prompt carries the note body", () => {
    const p = buildTitlePrompt("## Summary\n\nJEZGRO cleared the trademark search.");
    expect(p).toContain("JEZGRO cleared the trademark search.");
    expect(p).toContain("single most important claim");
  });
});

describe("gotchas get a one-line lesson read off the finished note", () => {
  const cfg = {
    provider: "claude-cli",
    models: { classify: "claude-haiku-4-5-20251001", distill: "claude-sonnet-4-6" },
  } as unknown as Config;

  const session = {
    sessionId: "abc12345",
    projectSlug: "demo",
    rawSummary: "",
  } as unknown as Parameters<Distiller["run"]>[0];

  const gotcha: Classification = {
    category: "gotcha",
    topic: "t",
    project: "demo",
    confidence: 0.9,
    themes: [],
  };

  class StubDistiller extends Distiller {
    lessonCalls = 0;
    lessonTopic = "";
    constructor(
      private readonly cls: Classification,
      private readonly answer: () => Promise<string | null>,
    ) {
      super(cfg);
    }
    override async classify(): Promise<Classification> {
      return this.cls;
    }
    override async distill(): Promise<string> {
      return "## Summary\n\nBody.";
    }
    override async retitle(): Promise<string | null> {
      return "a-title";
    }
    override async lesson(
      _session: Parameters<Distiller["lesson"]>[0],
      _markdown: string,
      cls: Classification,
    ): Promise<string | null> {
      this.lessonCalls += 1;
      this.lessonTopic = cls.topic;
      return this.answer();
    }
  }

  it("carries the lesson on a gotcha note", async () => {
    const d = new StubDistiller(gotcha, async () => "Pin the npm version CI uses.");
    expect(kept(await d.run(session, "", "")).lesson).toBe("Pin the npm version CI uses.");
  });

  // Only gotchas reach CLAUDE.md, so other categories don't pay for the call.
  it("skips the call for other categories", async () => {
    const d = new StubDistiller({ ...gotcha, category: "pattern" }, async () => "x");
    const note = kept(await d.run(session, "", ""));
    expect(note.lesson).toBeNull();
    expect(d.lessonCalls).toBe(0);
  });

  it("keeps the note with no lesson when the call fails", async () => {
    const d = new StubDistiller(gotcha, async () => {
      throw new ClaudeCliError("boom", 1, 500);
    });
    const note = kept(await d.run(session, "", ""));
    expect(note.markdown).toBe("## Summary\n\nBody.");
    expect(note.lesson).toBeNull();
  });

  it("lets a subscription limit through", async () => {
    const d = new StubDistiller(gotcha, async () => {
      throw new ClaudeCliLimitError("session", null);
    });
    await expect(d.run(session, "", "")).rejects.toThrow(ClaudeCliLimitError);
  });

  it("parseLesson takes the first line and strips wrappers", () => {
    expect(parseLesson('"Zod 4 toJSONSchema needs io: \\"input\\" with .transform()."\n')).toBe(
      'Zod 4 toJSONSchema needs io: \\"input\\" with .transform().',
    );
    expect(parseLesson("- Lesson: Pin the npm version CI uses.\nBecause it drifts.")).toBe(
      "Pin the npm version CI uses.",
    );
    expect(parseLesson("**Rule:** Verify webhook signatures first.")).toBe(
      "Verify webhook signatures first.",
    );
  });

  it("parseLesson unwraps a sentence the model put in backticks, keeping its code spans", () => {
    expect(parseLesson('`Zod 4 `z.toJSONSchema` needs `io: "input"` with transforms.`')).toBe(
      'Zod 4 `z.toJSONSchema` needs `io: "input"` with transforms.',
    );
    expect(parseLesson("`Render must run \\`npm ci --include=dev\\` (devDeps).`")).toBe(
      "Render must run `npm ci --include=dev` (devDeps).",
    );
    expect(parseLesson("`pnpm --filter <pkg> run <script>` is required to run scripts.")).toBe(
      "`pnpm --filter <pkg> run <script>` is required to run scripts.",
    );
    expect(parseLesson("Prefer `a` over `b`")).toBe("Prefer `a` over `b`");
  });

  it("parseLesson rejects NONE, an empty answer, or a ramble", () => {
    expect(parseLesson("NONE")).toBeNull();
    expect(parseLesson("None.")).toBeNull();
    expect(parseLesson("  \n")).toBeNull();
    expect(parseLesson("word ".repeat(60))).toBeNull();
  });

  it("the lesson prompt carries the title and note body and asks for one lasting rule", () => {
    const p = buildLessonPrompt("## Summary\n\nJEZGRO cleared the trademark search.", "jezgro-trademark-cleared");
    expect(p).toContain('The note is titled "jezgro-trademark-cleared"');
    expect(p).toContain("JEZGRO cleared the trademark search.");
    expect(p).toContain("one sentence, at most 160 characters");
    expect(p).toContain("Zod 4 `toJSONSchema` needs `io: \"input\"`");
    expect(p).toContain("not a task or the project's status");
    expect(p).toContain("output NONE");
  });

  // The title anchors the rule, so the call must see the retitle, not classify's guess.
  it("asks for the lesson with the retitled topic", async () => {
    const d = new StubDistiller(gotcha, async () => "x");
    await d.run(session, "", "");
    expect(d.lessonTopic).toBe("a-title");
  });
});

describe("costForRecord never logs an unpriced model as $0", () => {
  it("a model with no price on the provider is unknown (null), not free", () => {
    expect(costForRecord("kie", "claude-sonnet-5", 1000, 500, undefined, "standard")).toBeNull();
    expect(costForRecord("anthropic", "claude-unknown-9", 1000, 500, undefined, "standard")).toBeNull();
  });

  it("priced models still get a dollar figure", () => {
    expect(costForRecord("kie", "claude-haiku-4-5", 1_000_000, 0, undefined, "standard")).toBeCloseTo(0.28);
  });

  it("a complete config price for an unlisted model is used", () => {
    expect(
      costForRecord("kie", "claude-sonnet-5", 1_000_000, 0, { kie: { "claude-sonnet-5": { inputPer1M: 1, outputPer1M: 5 } } }, "standard"),
    ).toBeCloseTo(1);
  });
});

describe("probeProvider on a provider outage", () => {
  it("rejects once and leaves no unhandled rejection behind", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    try {
      await expect(
        probeProvider(
          {
            provider: "kie",
            kieApiKey: "kie-test",
            models: { classify: "claude-haiku-4-5", distill: "claude-sonnet-4-6" },
          } as unknown as Config,
          null,
        ),
      ).rejects.toThrow();
      // Let any orphaned promise settle and surface.
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.unstubAllGlobals();
    }
  });
});

describe("probeProvider when the provider is slow", () => {
  const cfg = {
    provider: "kie",
    kieApiKey: "kie-test",
    models: { classify: "claude-haiku-4-5", distill: "claude-sonnet-4-6" },
  } as unknown as Config;
  const never = (): Promise<Response> => new Promise(() => {});
  const ok = async (): Promise<Response> =>
    new Response(JSON.stringify({ content: [{ type: "text", text: "pong" }], usage: { input_tokens: 1, output_tokens: 1 } }));

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks once more after a timeout and passes if that answers", async () => {
    const fetch = vi.fn(ok).mockImplementationOnce(never);
    vi.stubGlobal("fetch", fetch);
    const probe = probeProvider(cfg, null);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(probe).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up after the second timeout", async () => {
    const fetch = vi.fn(never);
    vi.stubGlobal("fetch", fetch);
    const probe = expect(probeProvider(cfg, null)).rejects.toThrow(/no response within 30s/);
    await vi.advanceTimersByTimeAsync(45_000);
    await probe;
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
