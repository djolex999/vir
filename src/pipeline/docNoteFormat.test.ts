import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import { distillArticle } from "./articleDistiller.js";
import { DistillFormatError } from "./distiller.js";
import { distillPdf } from "./pdfDistiller.js";

// The classify call is answered first, the distill call second.
const llm = vi.hoisted(() => vi.fn());
vi.mock("./distiller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./distiller.js")>()),
  callLLM: llm,
}));

const cfg = {
  provider: "claude-cli",
  models: { classify: "claude-haiku-5-5", distill: "claude-sonnet-5" },
} as unknown as Config;
const article = { filePath: "/a/x.md", hash: "h", title: "X", tags: [], body: "text ".repeat(200), wordCount: 200 };
const pdf = { filePath: "/p/x.pdf", hash: "h", title: "X", text: "text ".repeat(200), pageCount: 1 };

describe.each([
  ["article", () => distillArticle(article, cfg)],
  ["pdf", () => distillPdf(pdf, cfg)],
] as const)("%s distill reply", (_kind, run) => {
  beforeEach(() => {
    llm.mockReset();
    llm.mockResolvedValueOnce('{"category":"reference","confidence":0.9}');
  });

  it("throws when the reply is not a note", async () => {
    llm.mockResolvedValueOnce("I can't write that page. What would you like instead?");
    await expect(run()).rejects.toThrow(DistillFormatError);
  });

  it("returns the page when it is one", async () => {
    llm.mockResolvedValueOnce("## Summary\nA note.");
    await expect(run()).resolves.toMatchObject({ markdown: "## Summary\nA note." });
  });
});
