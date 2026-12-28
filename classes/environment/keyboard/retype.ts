/**
 * Text typed over text typed just before (dictation changing a word). Only what PetPlay typed
 * itself, with nothing else since, is ever erased.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** What one Backspace deletes at a time. */
export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
}

const typedWords = (text: string) => text.match(/\S+\s*/g) ?? [];

/**
 * What to erase and type so that `text` stands where `over` was typed. `mine` is what was typed
 * there last with nothing between; when that does not end as it must, the user has gone elsewhere:
 * nothing is erased, and only the words `text` has more are typed.
 */
export function retype(mine: string, text: string, over: string): { over: string; text: string } {
  const from = graphemes(over);
  const to = graphemes(text);
  let same = 0;
  while (same < from.length && same < to.length && from[same] === to[same]) same++;
  const gone = from.slice(same).join("");
  if (mine.endsWith(gone)) return { over: gone, text: to.slice(same).join("") };
  return { over: "", text: typedWords(text).slice(typedWords(over).length).join("") };
}
