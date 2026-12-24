export type ReleaseSection = {title?: string; intro: string[]; items: string[]};
export type Release = {version: string; date?: string; sections: ReleaseSection[]};

/**
 * Parses the subset of Markdown used by CHANGELOG.md: "## version (date)", "### group", "- item", and paragraphs.
 * Throws on anything it cannot place, so a malformed changelog fails the build instead of publishing a partial page.
 */
export function parseChangelog(markdown: string): Release[] {
  const releases: Release[] = [];
  let open: string[] | undefined;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) {
      open = undefined;
      continue;
    }
    if (line.startsWith("# ")) continue;
    if (line.startsWith("## ")) {
      const match = /^## (Unreleased|v\d+\.\d+\.\d+)(?: \((\d{4}-\d{2}-\d{2})\))?$/.exec(line);
      if (!match || (match[1] !== "Unreleased" && !match[2])) throw Error("Invalid changelog release heading: " + line);
      releases.push({version: match[1], date: match[2], sections: [{intro: [], items: []}]});
      open = undefined;
      continue;
    }
    const release = releases.at(-1);
    if (!release) throw Error("Changelog text appears before the first release: " + line);
    if (line.startsWith("### ")) {
      release.sections.push({title: line.slice(4), intro: [], items: []});
      open = undefined;
      continue;
    }
    const section = release.sections.at(-1)!;
    if (line.startsWith("- ")) {
      open = section.items;
      open.push(line.slice(2));
    } else if (open) {
      open[open.length - 1] += " " + line.trim();
    } else {
      open = section.intro;
      open.push(line);
    }
  }
  for (const release of releases) {
    release.sections = release.sections.filter(({title, intro, items}) => title || intro.length || items.length);
  }
  if (!releases.some(release => release.date)) throw Error("The changelog has no published release");
  return releases;
}

export type Inline = {kind: "text" | "code"; text: string} | {kind: "link"; text: string; href: string};

/** Splits `code` and [links](https://…) out of a line. Everything else stays plain text. */
export function parseInline(text: string): Inline[] {
  const parts: Inline[] = [];
  let end = 0;
  for (const match of text.matchAll(/`([^`]+)`|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g)) {
    if (match.index > end) parts.push({kind: "text", text: text.slice(end, match.index)});
    parts.push(match[1] ? {kind: "code", text: match[1]} : {kind: "link", text: match[2], href: match[3]});
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push({kind: "text", text: text.slice(end)});
  return parts;
}
