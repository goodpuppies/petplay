/**
 * Colour emoji as pictures. UI text cannot have them (its fonts are outlines of one colour), but an
 * image can: `<UiImage texture={emojiTexture("🤝")} />`. They are Noto Color Emoji, packed by
 * `resources/fonts/noto-emoji/build.py`.
 */
const PACK = new URL("../resources/fonts/noto-emoji/emoji.pack", import.meta.url);
const TEXTURE = "emoji:";
const HEADER = 4;

type Pack = { index: Record<string, [offset: number, length: number]>; dataStart: number };

let pack: Pack | null = null;

function readAt(offset: number, length: number): Uint8Array {
  using file = Deno.openSync(PACK);
  file.seekSync(offset, Deno.SeekMode.Start);
  const bytes = new Uint8Array(length);
  for (let read = 0; read < length;) {
    const n = file.readSync(bytes.subarray(read));
    if (n === null) throw new Error("emoji.pack is cut short");
    read += n;
  }
  return bytes;
}

function loadPack(): Pack {
  if (!pack) {
    const length = new DataView(readAt(0, HEADER).buffer).getUint32(0, true);
    pack = {
      index: JSON.parse(new TextDecoder().decode(readAt(HEADER, length))),
      dataStart: HEADER + length,
    };
  }
  return pack;
}

/** The emoji's code points as the pack names them: without skin tone and presentation selector. */
function keyOf(emoji: string): string {
  return [...emoji].map((char) => char.codePointAt(0)!)
    .filter((code) => code !== 0xFE0F && !(code >= 0x1F3FB && code <= 0x1F3FF))
    .map((code) => code.toString(16)).join("-");
}

/** The `UiImage` texture of an emoji, or `null` for what is not one (or too new). */
export function emojiTexture(emoji: string): string | null {
  const key = keyOf(emoji.trim());
  return Object.hasOwn(loadPack().index, key) ? TEXTURE + key : null;
}

/** The PNG of a texture from {@link emojiTexture}; `null` for any other texture. */
export function emojiPng(texture: string): Uint8Array | null {
  if (!texture.startsWith(TEXTURE)) return null;
  const { index, dataStart } = loadPack();
  const at = Object.hasOwn(index, texture.slice(TEXTURE.length))
    ? index[texture.slice(TEXTURE.length)]
    : undefined;
  return at ? readAt(dataStart + at[0], at[1]) : null;
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Shown in colour by itself, or asked to be; not every character that has an emoji, like "©". */
const IN_COLOUR = /\p{Emoji_Presentation}|️/u;

/** Splits "🤝 Ellie connected" into the emoji and the rest; `null` if it does not start with one. */
export function leadingEmoji(text: string): { emoji: string; rest: string } | null {
  const first = graphemes.segment(text)[Symbol.iterator]().next().value?.segment;
  if (!first || !IN_COLOUR.test(first) || !emojiTexture(first)) return null;
  return { emoji: first, rest: text.slice(first.length).trimStart() };
}
