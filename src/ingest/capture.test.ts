import { describe, expect, it } from "vitest";
import { buildCaptureNote, captureRelPath, parseCaptureNote } from "./capture.js";
import { IngestError } from "./muninn.js";

const ID = "0b9f7c1e-1111-4222-8333-444455556666";
const RAW = `---\nid: "${ID}"\ntitle: "A | b [c]"\ndate: "2026-12-20"\nkind: "article"\nproject: "virgram"\nurl: "https://example.com/x"\n---\n# A b c\n\nBody.\n`;

describe("parseCaptureNote", () => {
  it("parses the generic fields", () => {
    expect(parseCaptureNote(RAW)).toMatchObject({
      id: ID,
      kind: "article",
      project: "virgram",
      url: "https://example.com/x",
      date: "2026-12-20",
    });
  });

  it("makes the title safe for the index table and wikilinks", () => {
    expect(parseCaptureNote(RAW).title).toBe("A b c");
    expect(parseCaptureNote('---\nid: x\ntitle: "one\\ntwo"\n---\nb\n').title).toBe("one two");
  });

  it("requires id and title, and refuses an unsafe id", () => {
    expect(() => parseCaptureNote("just text\n")).toThrow(/no YAML frontmatter/);
    expect(() => parseCaptureNote("---\ntitle: x\n---\nb\n")).toThrow(/no frontmatter `id`/);
    expect(() => parseCaptureNote("---\nid: x\n---\nb\n")).toThrow(/no frontmatter `title`/);
    expect(() => parseCaptureNote('---\nid: "../x"\ntitle: x\n---\nb\n')).toThrow(IngestError);
  });

  it("defaults kind to capture", () => {
    expect(parseCaptureNote("---\nid: x\ntitle: y\n---\nb\n").kind).toBe("capture");
  });
});

describe("buildCaptureNote", () => {
  it("renders deterministically, as type capture, without the source file path", () => {
    const out = buildCaptureNote(parseCaptureNote(RAW));
    expect(out).toBe(buildCaptureNote(parseCaptureNote(RAW)));
    expect(out).toContain("type: capture\n");
    expect(out).toContain('url: "https://example.com/x"');
    expect(out).not.toContain("source_path");
    expect(out.endsWith("# A b c\n\nBody.\n")).toBe(true);
  });

  it("adds a heading only when the body has none, and leaves out absent fields", () => {
    const out = buildCaptureNote(parseCaptureNote("---\nid: x\ntitle: Hello\n---\nplain body\n"));
    expect(out).toContain("# Hello\n\nplain body\n");
    expect(out).not.toMatch(/^(date|project|url):/m);
  });
});

describe("captureRelPath", () => {
  it("keeps a clean id and hashes one that is not a slug", () => {
    expect(captureRelPath(ID)).toBe(`captures/${ID}.md`);
    expect(captureRelPath("A b")).toMatch(/^captures\/a-b-[0-9a-f]{8}\.md$/);
    expect(captureRelPath("Ж")).toMatch(/^captures\/.*[0-9a-f]{8}\.md$/);
  });
});

describe("capture fields that reach the index and the log", () => {
  it("cleans kind and project, and drops a date that is not a date", () => {
    const n = parseCaptureNote('---\nid: x\ntitle: y\nkind: "a|b\\n## c"\nproject: "p [[x]]"\ndate: "soon | [x]"\n---\nb\n');
    expect(n).toMatchObject({ kind: "a b ## c", project: "p x", date: null });
    expect(parseCaptureNote('---\nid: x\ntitle: y\ndate: "2026-12-20T10:00:00+01:00"\n---\nb\n').date).toBe(
      "2026-12-20T10:00:00+01:00",
    );
  });
});
