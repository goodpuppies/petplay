/**
 * The shared look, after Garry's Mod's `NoticePanel`: a dark translucent box, an icon, and white
 * Arial-like text with a hard shadow. Sizes are its pixels on a 1080p screen.
 */
import React, { useEffect, useMemo, useState } from "react";
import { fromFileUrl } from "@std/path";
import {
  getMsdfFontAssets,
  measureMsdfTextNow,
  peekMsdfFontAssets,
} from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { UiImage } from "@petplay/classes/environment/ui/image.tsx";
import { drawableText, Text } from "@petplay/classes/environment/ui/text.tsx";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { wrapLines } from "./wrap.ts";

const FONT = "arimo";
export const FONT_SIZE = 18;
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

let characters: Set<string> | null = null;

/** `text` as the font can draw it. */
function drawable(text: string): string {
  if (!characters) {
    const font = peekMsdfFontAssets(FONT)?.font as { chars: { id: number }[] } | undefined;
    if (!font) return text;
    characters = new Set(font.chars.map((char) => String.fromCodePoint(char.id)));
  }
  const known = characters;
  return [...text].map((char) => {
    if (known.has(char) || char === "\n") return char;
    const standIn = drawableText(char);
    return [...standIn].every((c) => known.has(c)) ? standIn : "?";
  }).join("");
}

/** Text wrapped for a box, once its font has loaded; `null` until then. */
export function useLines(
  text: string,
  fontSize = FONT_SIZE,
): { lines: string[]; width: number } | null {
  const [ready, setReady] = useState(() => peekMsdfFontAssets(FONT) != null);
  useEffect(() => {
    if (ready) return;
    let mounted = true;
    void getMsdfFontAssets(FONT).then(() => mounted && setReady(true));
    return () => {
      mounted = false;
    };
  }, [ready]);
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

/** Text twice: the shadow, and the text itself. Without it white text is lost on a bright world. */
export function ShadowText(
  { children, color = "#ffffff", fontSize = FONT_SIZE }: {
    children: string;
    color?: string;
    fontSize?: number;
  },
) {
  const text = drawable(children);
  const offset = SHADOW * fontSize / FONT_SIZE;
  return (
    <Container positionType="relative" flexShrink={0}>
      <Container positionType="absolute" positionLeft={offset} positionTop={offset}>
        <Text font={FONT} color="#000000" fontSize={fontSize}>{text}</Text>
      </Container>
      <Container transformTranslateZ={TEXT_LIFT}>
        <Text font={FONT} color={color} fontSize={fontSize}>{text}</Text>
      </Container>
    </Container>
  );
}

/** Drawn by `icons/build.py`. */
const icon = (name: string) =>
  `file:${fromFileUrl(new URL(`./icons/${name}.png`, import.meta.url))}`;
const ICONS: Record<HudMessageKind, string> = {
  generic: icon("generic"),
  hint: icon("hint"),
  warning: icon("warning"),
  error: icon("error"),
  undo: icon("undo"),
  cleanup: icon("cleanup"),
};

const SWEEP_TICK_MS = 50;
const SWEEP_PX_PER_S = 200;

/** A thin green bar; with `null` a piece of it sweeps through from left to right. */
function ProgressBar({ progress, width }: { progress: number | null; width: number }) {
  const [now, setNow] = useState(0);
  const busy = progress === null;
  useEffect(() => {
    if (!busy) return;
    const start = performance.now();
    const timer = setInterval(() => setNow(performance.now() - start), SWEEP_TICK_MS);
    return () => clearInterval(timer);
  }, [busy]);
  const track = width - 2;
  let left = 0;
  let right = track * Math.min(1, Math.max(0, progress ?? 0));
  if (busy) {
    const piece = track * 0.25;
    left = (now / 1000 * SWEEP_PX_PER_S) % (track + piece) - piece;
    right = Math.min(track, left + piece);
    left = Math.max(0, left);
  }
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
      {right - left >= 0.5 && (
        <Container
          positionType="absolute"
          positionLeft={left}
          positionTop={0}
          width={right - left}
          height={3}
          backgroundColor="#00ff00"
          backgroundOpacity={1}
        />
      )}
    </Container>
  );
}

const NO_POINTER_EVENTS = () => false;

export function NoticeBox(
  { content, kind, color, progress, pixelSize, anchorY = "center" }: {
    content: { lines: string[]; width: number };
    /** No icon without one. */
    kind?: HudMessageKind;
    color?: string;
    progress?: number | null;
    /** For a box of its own; leave out inside another container. */
    pixelSize?: number;
    anchorY?: "center" | "bottom";
  },
) {
  const [width, height] = boxSize(content, {
    icon: kind !== undefined,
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
      borderRadius={1}
      backgroundColor="#141414"
      backgroundOpacity={0.6}
    >
      {kind !== undefined && (
        <Container
          width={ICON_SIZE + 2 * PADDING}
          height={ICON_SIZE + 2 * PADDING}
          flexShrink={0}
          alignItems="center"
          justifyContent="center"
        >
          <UiImage
            texture={ICONS[kind] ?? ICONS.generic}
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
