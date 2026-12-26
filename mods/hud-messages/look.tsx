/** The shared look: a dark translucent box, a round icon, white text with a hard shadow. */
import React, { useEffect, useMemo, useState } from "react";
import {
  getMsdfFontAssets,
  measureMsdfTextNow,
  peekMsdfFontAssets,
} from "@petplay/submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { Container } from "@petplay/submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { ICON_CODEPOINTS, type IconName } from "@petplay/classes/environment/ui/icons.tsx";
import { drawableText, Text } from "@petplay/classes/environment/ui/text.tsx";
import type { HudMessageKind } from "@petplay/classes/hudMessageTypes.ts";
import { wrapLines } from "./wrap.ts";

export const FONT_SIZE = 21;
export const LINE_HEIGHT = 25;
export const ICON_SIZE = 32;
export const PADDING = 4;
const TEXT_GAP = 8;
const MAX_TEXT_WIDTH = 460;
const MAX_LINES = 3;
const PROGRESS_HEIGHT = 9;
const SHADOW = 1.5;
/** Texts are drawn far to near, whatever their order here, so the text has to be nearer. */
const TEXT_LIFT = 4;

/** Text wrapped for a box, once its font has loaded; `null` until then. */
export function useLines(text: string, fontSize = FONT_SIZE): { lines: string[]; width: number } | null {
  const [ready, setReady] = useState(() => peekMsdfFontAssets("roboto") != null);
  useEffect(() => {
    if (ready) return;
    let mounted = true;
    void getMsdfFontAssets("roboto").then(() => mounted && setReady(true));
    return () => {
      mounted = false;
    };
  }, [ready]);
  return useMemo(() => {
    if (!ready) return null;
    const measure = (line: string) => measureMsdfTextNow(line, fontSize)?.width ?? 0;
    const lines = wrapLines(drawableText(text), MAX_TEXT_WIDTH, MAX_LINES, measure);
    return { lines, width: Math.max(...lines.map(measure)) };
  }, [text, fontSize, ready]);
}

/** The size of a {@link NoticeBox} around these lines. */
export function boxSize(
  content: { lines: string[]; width: number },
  { icon = true, progress = false } = {},
): [width: number, height: number] {
  return [
    Math.ceil(content.width + (icon ? ICON_SIZE + TEXT_GAP : TEXT_GAP) + TEXT_GAP + 2 * PADDING),
    Math.max(icon ? ICON_SIZE : 0, content.lines.length * LINE_HEIGHT) + 2 * PADDING +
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
  return (
    <Container positionType="relative" flexShrink={0}>
      <Container positionType="absolute" positionLeft={SHADOW} positionTop={SHADOW}>
        <Text color="#000000" fontSize={fontSize}>{children}</Text>
      </Container>
      <Container transformTranslateZ={TEXT_LIFT}>
        <Text color={color} fontSize={fontSize}>{children}</Text>
      </Container>
    </Container>
  );
}

const ICONS: Record<HudMessageKind, { background: string; color: string; glyph: IconName | string }> = {
  generic: { background: "#3b82d6", color: "#ffffff", glyph: "i" },
  hint: { background: "#f2c230", color: "#1c1c1c", glyph: "?" },
  warning: { background: "#f08a24", color: "#ffffff", glyph: "!" },
  error: { background: "#d23b30", color: "#ffffff", glyph: "close" },
  undo: { background: "#4aa84f", color: "#ffffff", glyph: "refresh" },
  cleanup: { background: "#8a6fc4", color: "#ffffff", glyph: "delete" },
};

function KindIcon({ kind }: { kind: HudMessageKind }) {
  const { background, color, glyph } = ICONS[kind] ?? ICONS.generic;
  const size = ICON_SIZE - 4;
  return (
    <Container width={ICON_SIZE} height={ICON_SIZE} flexShrink={0} alignItems="center" justifyContent="center">
      <Container
        width={size}
        height={size}
        borderRadius={size / 2}
        borderWidth={2}
        borderColor="#ffffff"
        backgroundColor={background}
        backgroundOpacity={1}
        alignItems="center"
        justifyContent="center"
      >
        {glyph in ICON_CODEPOINTS
          ? (
            <Text font="material-icons" fontSize={20} color={color}>
              {String.fromCodePoint(ICON_CODEPOINTS[glyph as IconName])}
            </Text>
          )
          : <Text fontSize={22} color={color}>{glyph}</Text>}
      </Container>
    </Container>
  );
}

/** A green bar, like a game's loading notice; `null` slides back and forth. */
function ProgressBar({ progress, width }: { progress: number | null; width: number }) {
  const [phase, setPhase] = useState(0);
  const busy = progress === null;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setPhase((p) => (p + 0.08) % 2), 80);
    return () => clearInterval(timer);
  }, [busy]);
  const track = width - 2;
  const fill = busy ? track * 0.25 : track * Math.min(1, Math.max(0, progress));
  const left = busy ? (track - fill) * (phase < 1 ? phase : 2 - phase) : 0;
  return (
    <Container width={width} height={6} positionType="relative" backgroundColor="#0a3a0a" backgroundOpacity={0.9}>
      <Container
        positionType="absolute"
        positionLeft={1 + left}
        positionTop={1}
        width={Math.max(1, fill)}
        height={4}
        backgroundColor="#22e022"
        backgroundOpacity={1}
      />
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
      flexDirection="column"
      justifyContent="space-between"
      borderRadius={4}
      backgroundColor="#141414"
      backgroundOpacity={0.72}
    >
      <Container flexDirection="row" alignItems="center" gap={TEXT_GAP} flexGrow={1}>
        {kind !== undefined && <KindIcon kind={kind} />}
        <Container
          flexDirection="column"
          justifyContent="center"
          paddingLeft={kind === undefined ? TEXT_GAP : 0}
        >
          {content.lines.map((line, i) => (
            <Container key={i} height={LINE_HEIGHT} flexDirection="row" alignItems="center">
              <ShadowText color={color}>{line}</ShadowText>
            </Container>
          ))}
        </Container>
      </Container>
      {progress !== undefined && <ProgressBar progress={progress} width={width - 2 * PADDING} />}
    </Container>
  );
}
