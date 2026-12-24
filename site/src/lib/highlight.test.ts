import { describe, expect, it } from "vitest";
import { NOTES } from "../data/notes";
import { highlightNote } from "./highlight";

describe("highlightNote", () => {
  it("escapes html first", () => {
    expect(highlightNote("a < b & c > d")).toBe('<span class="ln" style="--i:0">a &lt; b &amp; c &gt; d</span>');
  });
  it("wraps frontmatter keys only inside the frontmatter block", () => {
    const out = highlightNote('---\ntopic: "x"\n---\nbody topic: not a key');
    expect(out).toContain('<span class="fm-key">topic</span>: &quot;x&quot;');
    expect(out).toContain("body topic: not a key");
    expect(out.match(/fm-key/g)?.length).toBe(1);
  });
  it("wraps wikilinks and headings", () => {
    expect(highlightNote("see [[growthq]] now")).toContain('see <span class="wikilink">[[growthq]]</span> now');
    expect(highlightNote("## Context")).toContain('<span class="heading">## Context</span>');
  });
  it("marks the frontmatter fences", () => {
    const out = highlightNote("---\na: 1\n---\n");
    expect(out.match(/<span class="fence">---<\/span>/g)?.length).toBe(2);
  });
  it("tags the lines each callout points at, list items included", () => {
    const gotcha = highlightNote(NOTES[0]?.markdown ?? "");
    for (const part of ["links", "lesson", "source", "models", "confidence", "related"]) {
      expect(gotcha).toContain(`data-part="${part}"`);
    }
    expect(gotcha).toMatch(/data-part="models"[^>]*>  - &quot;/);
    expect(gotcha).toMatch(/data-part="related"[^>]*>- /);
  });
});
