import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.js";
import {
  buildAnthropicParams,
  callKie,
  callLLM,
  isRetryable,
  ModelRefusalError,
  normalizeModelName,
  resolveModelShorthand,
} from "./distiller.js";

describe("Haiku 5.5 model ids", () => {
  it("the `haiku` shorthand resolves to Haiku 5.5", () => {
    expect(resolveModelShorthand("haiku")).toBe("claude-haiku-5-5");
  });

  it("Kie keeps serving Haiku 4.5: its endpoint doesn't list 5.5", () => {
    expect(normalizeModelName("claude-haiku-5-5", "kie")).toBe("claude-haiku-4-5");
    expect(normalizeModelName(resolveModelShorthand("haiku"), "kie")).toBe("claude-haiku-4-5");
  });

  it("anthropic and claude-cli pass Haiku 5.5 through unchanged", () => {
    expect(normalizeModelName("claude-haiku-5-5", "anthropic")).toBe("claude-haiku-5-5");
    expect(normalizeModelName("claude-haiku-5-5", "claude-cli")).toBe("claude-haiku-5-5");
  });
});

describe("buildAnthropicParams — thinking off where a model thinks by default", () => {
  it("disables thinking on Haiku 5.5, so a 40-token retitle can't end inside a thinking block", () => {
    const p = buildAnthropicParams({ model: "claude-haiku-5-5", maxTokens: 40, prompt: "P" });
    expect(p.thinking).toEqual({ type: "disabled" });
    expect(p.max_tokens).toBe(40);
    expect(p.messages).toEqual([{ role: "user", content: "P" }]);
  });

  it("leaves other models' requests unchanged", () => {
    for (const model of ["claude-haiku-4-5-20251001", "claude-sonnet-5", "claude-sonnet-4-6"]) {
      expect(buildAnthropicParams({ model, maxTokens: 10, prompt: "P" })).not.toHaveProperty(
        "thinking",
      );
    }
  });
});

describe("callLLM on a refusal", () => {
  const cfg = { provider: "anthropic" } as Config;
  function clientReturning(resp: object): Anthropic {
    return { messages: { create: async () => resp } } as unknown as Anthropic;
  }

  it("throws ModelRefusalError instead of returning empty text", async () => {
    const client = clientReturning({
      stop_reason: "refusal",
      content: [],
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    await expect(
      callLLM(cfg, client, { prompt: "P", model: "claude-haiku-5-5", maxTokens: 40 }),
    ).rejects.toBeInstanceOf(ModelRefusalError);
  });

  it("is not retried: the same prompt gets the same verdict", () => {
    expect(isRetryable(new ModelRefusalError("claude-haiku-5-5"))).toBe(false);
  });

  it("still returns the text of a normal response", async () => {
    const client = clientReturning({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Fix PATH lookup" }],
      usage: { input_tokens: 10, output_tokens: 4 },
    });
    await expect(
      callLLM(cfg, client, { prompt: "P", model: "claude-haiku-5-5", maxTokens: 40 }),
    ).resolves.toBe("Fix PATH lookup");
  });
});

describe("callLLM on an empty or cut-off reply", () => {
  const cfg = { provider: "anthropic" } as Config;
  const reply = (stop_reason: string, text: string): Anthropic =>
    ({
      messages: {
        create: async () => ({
          stop_reason,
          content: text === "" ? [] : [{ type: "text", text }],
          usage: { input_tokens: 10, output_tokens: 4 },
        }),
      },
    }) as unknown as Anthropic;
  const call = (client: Anthropic, extra: object = {}): Promise<string> =>
    callLLM(cfg, client, {
      prompt: "P", model: "claude-sonnet-5", maxTokens: 40, cost: { stage: "distill" }, ...extra,
    });

  it("throws on an empty reply instead of letting it replace a note", async () => {
    await expect(call(reply("end_turn", ""))).rejects.toThrow(/empty reply/);
    await expect(call(reply("end_turn", "  \n"))).rejects.toThrow(/empty reply/);
  });

  it("does not fail a reachability probe over an empty reply", async () => {
    await expect(call(reply("max_tokens", ""), { cost: undefined })).resolves.toBe("");
  });

  it("throws on a cut-off reply when the caller needs a whole note", async () => {
    await expect(call(reply("max_tokens", "## Summary\nhalf"), { wholeReply: true })).rejects.toThrow(/cut off/);
  });

  it("still returns a cut-off reply to callers that can use a partial one", async () => {
    await expect(call(reply("max_tokens", "partial"))).resolves.toBe("partial");
  });
});

describe("callKie reply shape", () => {
  const kie = (body: object) =>
    callKie({
      apiKey: "k", model: "claude-sonnet-4-6", maxTokens: 10, prompt: "P",
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
    });

  it("reads every text block, not just the first block", async () => {
    const r = await kie({ content: [{ type: "thinking" }, { type: "text", text: "a" }, { type: "text", text: "b" }] });
    expect(r.text).toBe("a\nb");
  });

  it("reports a reply stopped at the token cap", async () => {
    expect((await kie({ stop_reason: "max_tokens", content: [{ type: "text", text: "a" }] })).truncated).toBe(true);
    expect((await kie({ stop_reason: "end_turn", content: [{ type: "text", text: "a" }] })).truncated).toBe(false);
  });
});
