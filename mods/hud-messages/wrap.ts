/** Breaks text into lines no wider than `maxWidth`, and cuts what does not fit in `maxLines`. */
export function wrapLines(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: (line: string) => number,
): string[] {
  const lines: string[] = [];
  let line = "";
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  for (let i = 0; i < words.length; i++) {
    let word = words[i]!;
    const joined = line === "" ? word : `${line} ${word}`;
    if (measure(joined) <= maxWidth) {
      line = joined;
      continue;
    }
    if (line !== "") lines.push(line);
    // A path or an id can be longer than a line by itself.
    while (word.length > 1 && measure(word) > maxWidth) {
      const length = fitting(word, maxWidth, measure);
      lines.push(word.slice(0, length));
      word = word.slice(length);
    }
    line = word;
    if (lines.length > maxLines) break;
  }
  if (line !== "") lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = `${kept[maxLines - 1]!}...`;
  kept[maxLines - 1] = measure(last) <= maxWidth
    ? last
    : `${last.slice(0, fitting(last, maxWidth - measure("..."), measure))}...`;
  return kept;
}

/** How many characters of `text` fit, at least one. */
function fitting(text: string, maxWidth: number, measure: (line: string) => number): number {
  let low = 1;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(text.slice(0, middle)) <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return low;
}
