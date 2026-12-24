function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Which callout next to the note a line belongs to.
const KEY_PART: Record<string, string> = {
  confidence: "confidence",
  lesson: "lesson",
  models: "models",
  session_id: "source",
  date: "source",
};

// One block per line, so lines can be written in one after another (--i) and
// lit up from the callouts (data-part). Input is our own constant strings, but
// it is escaped anyway so the output is inert.
export function highlightNote(md: string): string {
  let fences = 0;
  let part = "";
  return escapeHtml(md)
    .replace(/\n$/, "")
    .split("\n")
    .map((raw, i) => {
      let line = raw;
      let cls = "ln";
      if (line === "---" && fences < 2) {
        fences += 1;
        part = "";
        cls += " fm";
        line = '<span class="fence">---</span>';
      } else if (fences === 1) {
        cls += " fm";
        const key = line.match(/^([a-z_]+):/)?.[1];
        // An indented list item stays with the key above it.
        if (key) part = KEY_PART[key] ?? "";
        line = line.replace(/^([a-z_]+)(:)/, '<span class="fm-key">$1</span>$2');
      } else {
        if (/^#{1,6} /.test(line)) {
          part = line === "## Related" ? "related" : "";
          line = `<span class="heading">${line}</span>`;
        } else if (/^(Project|Category): /.test(line)) part = "links";
        else if (line === "" && part === "links") part = "";
        line = line
          .replace(/\[\[[^\]]+\]\]/g, (m) => `<span class="wikilink">${m}</span>`)
          .replace(/\*\*([^*]+)\*\*/g, '<span class="strong">**$1**</span>');
      }
      return `<span class="${cls}"${part ? ` data-part="${part}"` : ""} style="--i:${i}">${line}</span>`;
    })
    .join("");
}
