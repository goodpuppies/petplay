/**
 * Fitting text to a width for MSDF `Text`, which lays out one line per `\n` and never wraps or
 * truncates by itself.
 */

/** Breaks greedily at spaces; a single word wider than the line keeps a line to itself. */
export async function wrapText(
  text: string,
  maxWidth: number,
  measure: (line: string) => Promise<number>,
): Promise<string> {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line === "" ? word : `${line} ${word}`;
      if (line !== "" && await measure(candidate) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/** Cuts `text` to fit on one line, ending in an ellipsis when anything was cut. */
export async function truncateText(
  text: string,
  maxWidth: number,
  measure: (line: string) => Promise<number>,
): Promise<string> {
  if (await measure(text) <= maxWidth) return text;
  // Longest prefix that still fits with the ellipsis, by binary search over characters.
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (await measure(`${text.slice(0, mid).trimEnd()}…`) <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low).trimEnd()}…`;
}

/** Synchronous variant of {@link truncateText} for already-loaded MSDF fonts. */
export function truncateTextSync(
  text: string,
  maxWidth: number,
  measure: (line: string) => number,
  /** The default MSDF font has no `…` glyph: pass "..." for text drawn with it. */
  ellipsis = "…",
): string {
  if (maxWidth <= 0 || measure(text) <= maxWidth) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(`${text.slice(0, mid).trimEnd()}${ellipsis}`) <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low).trimEnd()}${ellipsis}`;
}

/**
 * Wraps `text` into at most `maxLines` lines, for already-loaded MSDF fonts. Breaks at spaces,
 * and inside a word wider than a line (a file name); what doesn't fit ends in an ellipsis.
 */
export function wrapLinesSync(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: (line: string) => number,
  ellipsis = "...",
): string {
  if (maxWidth <= 0) return text;
  const lines: string[] = [];
  let rest = text.replace(/\s+/g, " ").trim();
  while (rest !== "" && lines.length < maxLines - 1 && measure(rest) > maxWidth) {
    // The longest prefix that fits, at least one character.
    let low = 1;
    let high = rest.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (measure(rest.slice(0, mid).trimEnd()) <= maxWidth) low = mid;
      else high = mid - 1;
    }
    const space = rest.lastIndexOf(" ", low);
    const cut = space > 0 ? space : low;
    lines.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "") lines.push(truncateTextSync(rest, maxWidth, measure, ellipsis));
  return lines.join("\n");
}
