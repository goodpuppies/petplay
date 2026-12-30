/**
 * A list of equally high lines that scrolls by whole lines: with the thumbstick or the wheel while
 * pointed at, or by its scrollbar. Only the lines in view are mounted, so its length costs nothing.
 */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { type GrabHand, readFreeHandStickY } from "../oneHandScale.ts";
import { useDesktopDriven } from "../desktopDriven.ts";
import { Grid, useCellRect } from "./grid.tsx";
import { COLOR, INNER_GAP } from "./tokens.ts";
import { barOffset, clampOffset } from "./scrollModel.ts";

const BAR_WIDTH = 24;
const MIN_THUMB = 48;
const STICK_LINES_PER_SECOND = 14;
const WHEEL_LINES = 2;

type UiPointerEvent = {
  pointerId?: number;
  pointerType?: string;
  button?: number;
  deltaY?: number;
  point?: THREE.Vector3;
  /** The scene's rays have an input source; those of a UI actor (`petplay/settingsUi.tsx`) a hand. */
  pointerState?: { inputSource?: { handedness?: string }; hand?: string };
  currentTarget?: {
    setPointerCapture?: (id: number) => void;
    releasePointerCapture?: (id: number) => void;
  };
  stopPropagation?: () => void;
};

const local = new THREE.Vector3();

function ScrollBar({ height, offset, count, rows, onScroll }: {
  height: number;
  offset: number;
  count: number;
  rows: number;
  onScroll: (offset: number) => void;
}) {
  const track = useRef<THREE.Object3D | null>(null);
  /** The pointer that drags, and how far from the thumb's middle it took hold. */
  const drag = useRef<{ id: number; hold: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (track.current) track.current.userData.petplayScrollBar = true;
  });
  const thumb = Math.max(MIN_THUMB, height * rows / count);
  const top = (height - thumb) * offset / (count - rows);
  const yOf = (event: UiPointerEvent): number | null => {
    if (!event.point || !track.current) return null;
    // A container's own space goes from -0.5 to 0.5 across it.
    return (0.5 - track.current.worldToLocal(local.copy(event.point)).y) * height;
  };
  const end = (event: UiPointerEvent) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget?.releasePointerCapture?.(event.pointerId!);
  };
  return (
    <Container
      ref={track}
      positionType="absolute"
      positionRight={0}
      positionTop={0}
      width={BAR_WIDTH}
      height={height}
      borderRadius={BAR_WIDTH / 2}
      backgroundColor={COLOR.tile}
      onPointerOver={() => setHovered(true)}
      onPointerOut={() => setHovered(false)}
      onPointerDown={(event: UiPointerEvent) => {
        if (event.pointerType === "grab" || (event.button ?? 0) !== 0) return;
        const y = yOf(event);
        if (y == null || event.pointerId == null) return;
        event.stopPropagation?.();
        const onThumb = y >= top && y <= top + thumb;
        drag.current = { id: event.pointerId, hold: onThumb ? y - top - thumb / 2 : 0 };
        event.currentTarget?.setPointerCapture?.(event.pointerId);
        if (!onThumb) onScroll(barOffset(y, height, thumb, count, rows));
      }}
      onPointerMove={(event: UiPointerEvent) => {
        if (drag.current == null || drag.current.id !== event.pointerId) return;
        const y = yOf(event);
        if (y != null) onScroll(barOffset(y - drag.current.hold, height, thumb, count, rows));
      }}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <Container
        pointerEvents="none"
        positionType="absolute"
        positionLeft={4}
        positionTop={top + 4}
        width={BAR_WIDTH - 8}
        height={thumb - 8}
        borderRadius={(BAR_WIDTH - 8) / 2}
        backgroundColor={hovered ? COLOR.ink : COLOR.inkDim}
      />
    </Container>
  );
}

export function ScrollList({ active, list, count, rows, line }: {
  /** Scrolled back to the top while not. */
  active: boolean;
  /** Which list this is, when it can change: another one starts at the top. */
  list?: string;
  count: number;
  /** Lines in view. */
  rows: number;
  /** Draws line `index` in row `row` of the list's one-column grid. */
  line: (index: number, row: number) => React.ReactNode;
}) {
  const rect = useCellRect();
  const [scrolled, setScrolled] = useState(0);
  // The list gets shorter when people leave.
  const offset = clampOffset(scrolled, count, rows);
  const pointing = useRef(new Map<number, GrabHand | null>());
  const pushed = useRef({ left: 0, right: 0 });
  // In 2D the left stick is WASD, for walking in VRChat.
  const walking = useDesktopDriven("left");
  const by = (lines: number) =>
    setScrolled((at) => clampOffset(clampOffset(at, count, rows) + lines, count, rows));
  useEffect(() => {
    if (active) return;
    setScrolled(0);
    pointing.current.clear();
  }, [active]);
  useEffect(() => setScrolled(0), [list]);
  useFrame((_state, delta) => {
    if (!active || count <= rows) return;
    for (const hand of ["left", "right"] as const) {
      const pointed = !(walking && hand === "left") &&
        [...pointing.current.values()].includes(hand);
      const stick = pointed ? readFreeHandStickY(hand) : 0;
      if (stick === 0) {
        pushed.current[hand] = 0;
        continue;
      }
      // A flick moves one line at once.
      const before = pushed.current[hand] || -Math.sign(stick);
      const total = before - stick * STICK_LINES_PER_SECOND * Math.min(delta, 0.05);
      const lines = Math.trunc(total);
      // Never exactly 0, which stands for a stick at rest.
      pushed.current[hand] = total - lines || -Math.sign(stick) * 1e-6;
      if (lines !== 0) by(lines);
    }
  });
  if (!rect) return null;
  const scrolls = count > rows;
  return (
    <Container
      width={rect.width}
      height={rect.height}
      positionType="relative"
      onPointerEnter={(event: UiPointerEvent) => {
        const hand = event.pointerState?.inputSource?.handedness ??
          event.pointerState?.hand;
        if (event.pointerId == null || event.pointerType === "grab") return;
        pointing.current.set(event.pointerId, hand === "left" || hand === "right" ? hand : null);
      }}
      onPointerLeave={(event: UiPointerEvent) => {
        if (event.pointerId != null) pointing.current.delete(event.pointerId);
      }}
      onWheel={scrolls
        ? (event: UiPointerEvent) => {
          if (!event.deltaY) return;
          event.stopPropagation?.();
          by(Math.sign(event.deltaY) * WHEEL_LINES);
        }
        : undefined}
    >
      <Grid
        cols={1}
        rows={rows}
        width={rect.width - (scrolls ? BAR_WIDTH + INNER_GAP : 0)}
        height={rect.height}
        padding={0}
        gap={INNER_GAP}
      >
        {Array.from(
          { length: Math.min(rows, count) },
          (_, row) => line(offset + row, row),
        )}
      </Grid>
      {scrolls && (
        <ScrollBar
          height={rect.height}
          offset={offset}
          count={count}
          rows={rows}
          onScroll={setScrolled}
        />
      )}
    </Container>
  );
}
