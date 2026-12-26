/**
 * Colour emoji as pictures. UI text cannot have them (its fonts are outlines of one colour), but an
 * image can: `<UiImage texture={emojiTexture("🤝", useSetting("emojiStyle"))} />`. The pictures are
 * packs made by `resources/fonts/emoji/build.py`.
 */
export type EmojiStyle = "noto" | "twemoji";

const PACKS: Record<EmojiStyle, URL> = {
  noto: new URL("../resources/fonts/emoji/noto.pack", import.meta.url),
  twemoji: new URL("../resources/fonts/emoji/twemoji.pack", import.meta.url),
};
/** `emoji:<style>/<key>` */
const TEXTURE = /^emoji:(noto|twemoji)\/([0-9a-f-]+)$/;
const HEADER = 4;

type Pack = { index: Record<string, [offset: number, length: number]>; dataStart: number };

const packs = new Map<EmojiStyle, Pack>();

function readAt(style: EmojiStyle, offset: number, length: number): Uint8Array {
  using file = Deno.openSync(PACKS[style]);
  file.seekSync(offset, Deno.SeekMode.Start);
  const bytes = new Uint8Array(length);
  for (let read = 0; read < length;) {
    const n = file.readSync(bytes.subarray(read));
    if (n === null) throw new Error(`${style}.pack is cut short`);
    read += n;
  }
  return bytes;
}

function loadPack(style: EmojiStyle): Pack {
  let pack = packs.get(style);
  if (!pack) {
    const length = new DataView(readAt(style, 0, HEADER).buffer).getUint32(0, true);
    pack = {
      index: JSON.parse(new TextDecoder().decode(readAt(style, HEADER, length))),
      dataStart: HEADER + length,
    };
    packs.set(style, pack);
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
export function emojiTexture(emoji: string, style: EmojiStyle = "twemoji"): string | null {
  const key = keyOf(emoji.trim());
  // One that only the other style has is better than none.
  for (const from of [style, "noto", "twemoji"] as const) {
    if (Object.hasOwn(loadPack(from).index, key)) return `emoji:${from}/${key}`;
  }
  return null;
}

/** The PNG of a texture from {@link emojiTexture}; `null` for any other texture. */
export function emojiPng(texture: string): Uint8Array | null {
  const match = TEXTURE.exec(texture);
  if (!match) return null;
  const style = match[1] as EmojiStyle;
  const { index, dataStart } = loadPack(style);
  const at = Object.hasOwn(index, match[2]!) ? index[match[2]!] : undefined;
  return at ? readAt(style, dataStart + at[0], at[1]) : null;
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
