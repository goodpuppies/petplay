/**
 * The shared look, after Garry's Mod's `NoticePanel`: a dark translucent box, an icon, and white
 * Arial-like text with a hard shadow. Sizes are its pixels on a 1080p screen.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { computed, type ReadonlySignal, signal } from "@preact/signals-core";
import { useFrame } from "@react-three/fiber/webgpu";
import { fromFileUrl } from "@std/path";
import {
  getMsdfFontAssets,
  measureMsdfTextNow,
  peekMsdfFontAssets,
} from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import { SPRING_SMOOTH, useSpringSignal } from "@petplay/classes/environment/ui/motion.ts";
import { drawableText, Text } from "@petplay/classes/environment/ui/text.tsx";
import { type EmojiStyle, emojiTexture } from "@petplay/classes/emoji.ts";
import { useSetting } from "@petplay/classes/settings.ts";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { wrapLines } from "./wrap.ts";

const FONT = "arimo";
/** `Text` sizes by line height: this gives letters of 18 px to the em, the game's. */
export const FONT_SIZE = 20;
/** Above the middle of a line, as part of the font size, so capitals have equal space around them. */
const BASELINE_DROP = 0.322;
/** Not the game's: its corners are square. */
const CORNER_RADIUS = 7;
const LINE_HEIGHT = 21;
const ICON_SIZE = 27;
/** Around everything, and around the icon. */
const PADDING = 3;
/** Added to the text's size, half on each side. */
const TEXT_EXTRA_WIDTH = 16;
const TEXT_EXTRA_HEIGHT = 6;
const MAX_TEXT_WIDTH = 400;
const MAX_LINES = 3;
const PROGRESS_HEIGHT = 10;
const SHADOW = 1;
/** Texts are drawn far to near, whatever their order here, so the text has to be nearer. */
const TEXT_LIFT = 4;

type Atlas = {
  chars: { id: number; yoffset: number; height: number }[];
  common: { base: number; lineHeight: number };
};

/** Once the font has loaded, by character. */
let characters: Map<string, Atlas["chars"][number]> | null = null;
let common: Atlas["common"] | null = null;

function loadCharacters(): typeof characters {
  if (!characters) {
    const font = peekMsdfFontAssets(FONT)?.font as Atlas | undefined;
    if (!font) return null;
    common = font.common;
    characters = new Map(font.chars.map((char) => [String.fromCodePoint(char.id), char]));
  }
  return characters;
}

/** `text` as the font can draw it. */
function drawable(text: string): string {
  const known = loadCharacters();
  if (!known) return text;
  return [...text].map((char) => {
    if (known.has(char) || char === "\n") return char;
    const standIn = drawableText(char);
    return [...standIn].every((c) => known.has(c)) ? standIn : "?";
  }).join("");
}

/** From the baseline up to the top of the text's highest letter, as part of the font size. */
function inkTop(text: string): number {
  const known = loadCharacters();
  if (!known || !common) return 0;
  let top = -Infinity;
  for (const char of text) {
    const at = known.get(char);
    if (at && at.height > 0) top = Math.max(top, common.base - at.yoffset);
  }
  return Number.isFinite(top) ? top / common.lineHeight : 0;
}

function useFontReady(): boolean {
  const [ready, setReady] = useState(() => peekMsdfFontAssets(FONT) != null);
  useEffect(() => {
    if (ready) return;
    let mounted = true;
    void getMsdfFontAssets(FONT).then(() => mounted && setReady(true));
    return () => {
      mounted = false;
    };
  }, [ready]);
  return ready;
}

/** Text wrapped for a box, once its font has loaded; `null` until then. */
export function useLines(
  text: string,
  fontSize = FONT_SIZE,
): { lines: string[]; width: number } | null {
  const ready = useFontReady();
  return useMemo(() => {
    if (!ready) return null;
    const measure = (line: string) =>
      measureMsdfTextNow(line, fontSize, undefined, "left", FONT)?.width ?? 0;
    const lines = wrapLines(drawable(text), MAX_TEXT_WIDTH, MAX_LINES, measure);
    return { lines, width: Math.max(...lines.map(measure)) };
  }, [text, fontSize, ready]);
}

/** The size of a {@link NoticeBox} around these lines. */
export function boxSize(
  content: { lines: string[]; width: number },
  { icon = true, progress = false } = {},
): [width: number, height: number] {
  const iconSpace = icon ? ICON_SIZE + 2 * PADDING : 0;
  return [
    Math.ceil(content.width) + TEXT_EXTRA_WIDTH + iconSpace + 2 * PADDING,
    Math.max(content.lines.length * LINE_HEIGHT + TEXT_EXTRA_HEIGHT, iconSpace) + 2 * PADDING +
    (progress ? PROGRESS_HEIGHT : 0),
  ];
}

/**
 * A line of text twice: the shadow, and the text itself. Without it white text is lost on a bright
 * world. `Text` is as high as its letters, so centring it would move a line up for every "p" in it;
 * here the baseline has a fixed place.
 */
export function ShadowText(
  { children, color = "#ffffff", fontSize = FONT_SIZE }: {
    children: string;
    color?: string;
    fontSize?: number;
  },
) {
  const text = drawable(children);
  const ready = useFontReady();
  const width = useMemo(
    () => ready ? measureMsdfTextNow(text, fontSize, undefined, "left", FONT)?.width ?? 0 : 0,
    [ready, text, fontSize],
  );
  const height = LINE_HEIGHT * fontSize / FONT_SIZE;
  const top = height / 2 + (BASELINE_DROP - inkTop(text)) * fontSize;
  const offset = SHADOW * fontSize / FONT_SIZE;
  return (
    <Container positionType="relative" flexShrink={0} width={width} height={height}>
      <Container positionType="absolute" positionLeft={offset} positionTop={top + offset}>
        <Text font={FONT} color="#000000" fontSize={fontSize}>{text}</Text>
      </Container>
      <Container
        positionType="absolute"
        positionLeft={0}
        positionTop={top}
        transformTranslateZ={TEXT_LIFT}
      >
        <Text font={FONT} color={color} fontSize={fontSize}>{text}</Text>
      </Container>
    </Container>
  );
}

/** Drawn by `icons/build.py`. */
const file = (name: string) =>
  `file:${fromFileUrl(new URL(`./icons/${name}.png`, import.meta.url))}`;
const ICONS: Record<HudMessageKind, string> = {
  generic: file("generic"),
  hint: file("hint"),
  warning: file("warning"),
  error: file("error"),
  undo: file("undo"),
  cleanup: file("cleanup"),
};

/** An emoji's picture, or the kind's icon without one (or without a picture of it). */
function iconTexture(
  kind: HudMessageKind | undefined,
  emoji: string | undefined,
  style: EmojiStyle,
): string | null {
  return (emoji && emojiTexture(emoji, style)) || (kind ? ICONS[kind] ?? ICONS.generic : null);
}

const SWEEP_PX_PER_S = 200;

/** A thin green bar; with `null` a piece of it sweeps through from left to right. */
function ProgressBar({ progress, width }: { progress: number | null; width: number }) {
  const track = width - 2;
  return (
    <Container
      positionType="absolute"
      positionLeft={PADDING + 7}
      positionBottom={8}
      width={width}
      height={5}
      backgroundColor="#003200"
      backgroundOpacity={1}
      borderWidth={1}
      borderColor="#0a4a0a"
    >
      {progress === null
        ? <Sweep track={track} />
        : <Fill part={Math.min(1, Math.max(0, progress))} track={track} />}
    </Container>
  );
}

/** Glides to each new value, however rarely they come. */
function Fill({ part, track }: { part: number; track: number }) {
  const { value } = useSpringSignal(part, SPRING_SMOOTH, 0);
  const width = useMemo(() => computed(() => track * value.value), [track, value]);
  return <BarPiece left={0} width={width} />;
}

function Sweep({ track }: { track: number }) {
  const [left] = useState(() => signal(0));
  const [width] = useState(() => signal(0));
  const travelled = useRef(0);
  useFrame((_state, delta) => {
    const piece = track * 0.25;
    travelled.current = (travelled.current + delta * SWEEP_PX_PER_S) % (track + piece);
    const end = travelled.current;
    left.value = Math.max(0, end - piece);
    width.value = Math.min(track, end) - left.value;
  });
  return <BarPiece left={left} width={width} />;
}

function BarPiece(
  { left, width }: { left: number | ReadonlySignal<number>; width: ReadonlySignal<number> },
) {
  return (
    <Container
      positionType="absolute"
      positionLeft={left}
      positionTop={0}
      width={width}
      height={3}
      backgroundColor="#00ff00"
      backgroundOpacity={1}
    />
  );
}

const NO_POINTER_EVENTS = () => false;

export function NoticeBox(
  { content, kind, icon, color, progress, pixelSize, anchorY = "center" }: {
    content: { lines: string[]; width: number };
    /** No icon without one or the other. */
    kind?: HudMessageKind;
    icon?: string;
    color?: string;
    progress?: number | null;
    /** For a box of its own; leave out inside another container. */
    pixelSize?: number;
    anchorY?: "center" | "bottom";
  },
) {
  const texture = iconTexture(kind, icon, useSetting("emojiStyle"));
  const [width, height] = boxSize(content, {
    icon: texture !== null,
    progress: progress !== undefined,
  });
  return (
    <Container
      {...(pixelSize === undefined ? {} : { pixelSize, anchorX: "center" as const, anchorY })}
      pointerEventsType={NO_POINTER_EVENTS}
      width={width}
      height={height}
      flexShrink={0}
      padding={PADDING}
      paddingBottom={PADDING + (progress !== undefined ? PROGRESS_HEIGHT : 0)}
      flexDirection="row"
      alignItems="center"
      borderRadius={CORNER_RADIUS}
      backgroundColor="#141414"
      backgroundOpacity={0.6}
    >
      {texture !== null && (
        <Container
          width={ICON_SIZE + 2 * PADDING}
          height={ICON_SIZE + 2 * PADDING}
          flexShrink={0}
          alignItems="center"
          justifyContent="center"
        >
          <UiImage
            texture={texture}
            width={ICON_SIZE}
            height={ICON_SIZE}
            fit="contain"
            positionType="relative"
          />
        </Container>
      )}
      <Container flexDirection="column" flexGrow={1} alignItems="center" justifyContent="center">
        {content.lines.map((line, i) => (
          <Container key={i} height={LINE_HEIGHT} flexDirection="row" alignItems="center">
            <ShadowText color={color}>{line}</ShadowText>
          </Container>
        ))}
      </Container>
      {progress !== undefined && <ProgressBar progress={progress} width={width - 20} />}
    </Container>
  );
}
