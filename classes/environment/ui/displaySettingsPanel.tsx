/**
 * Display settings panel built 100% on PetPlay's recursive `<Grid>` / `<Cell>` system.
 *
 * Related settings share a tile with a heading: where the display is anchored, sharing, and the
 * display itself. What the display shows is not here, but in `displaySourcePicker.tsx`.
 *
 * Adapts to the toolbar's docked edge via `orientation`:
 * - `"horizontal"` (default, for `above`/`below` toolbars): 6 units wide, sharing beside display.
 * - `"vertical"` (for `left`/`right` side toolbars): 4 units wide, the tiles stacked.
 */
import React from "react";
import type { AllowedPointerEventsType } from "@pmndrs/pointer-events";
import { Text } from "./text.tsx";
import { Icon } from "./icons.tsx";
import { Cell, Grid } from "./grid.tsx";
import { GridSlider, GridToggle } from "./gridControls.tsx";
import { SharePlaceIcon } from "../sharePlaceIcon.tsx";
import { COLOR, GAP, INNER_GAP, RADIUS, unitSpan } from "./tokens.ts";

export type DisplaySettingsPanelProps = {
  /** `"horizontal"` above/below a display, `"vertical"` beside a display. */
  orientation?: "horizontal" | "vertical";
  anchorLabel: string;
  anchorOptions: ReadonlyArray<{ id: string; label: string }>;
  selectedAnchorId: string;
  onSelectAnchor: (id: string) => void;
  opacity: number;
  onChangeOpacity: (next: number) => void;
  curvature: number;
  onChangeCurvature: (next: number) => void;
  showLaserMouse?: boolean;
  laserMouse: boolean;
  onChangeLaserMouse: (next: boolean) => void;
  autoHide: boolean;
  onChangeAutoHide: (next: boolean) => void;
  hqQuad?: boolean;
  onChangeHqQuad?: (next: boolean) => void;
  showSharing?: boolean;
  shared?: boolean;
  onChangeShared?: (next: boolean) => void;
  /** People get it at its place in the game world, rather than as a feed. */
  sharedInWorld?: boolean;
  shareSound?: boolean;
  onChangeShareSound?: (next: boolean) => void;
  allowRemoteControl?: boolean;
  onChangeAllowRemoteControl?: (next: boolean) => void;
  /** Someone else's screen: how loud its sound plays, when it comes with sound. */
  volume?: number;
  onChangeVolume?: (next: number) => void;
  onResetPose: () => void;
  pixelSize?: number;
  pointerEventsType?: AllowedPointerEventsType;
  showGuides?: boolean;
};

/** Tracks a one-unit tile splits into: one for its heading, the rest for its controls. */
const TILE_TRACKS = 4;
/** The same for a two-unit tile: a heading and three rows of controls. */
const TALL_TILE_TRACKS = 10;

/** The panel's outer size in its own units. */
export function displaySettingsPanelSize(options: {
  vertical: boolean;
  sharing: boolean;
  volume: boolean;
}): { cols: number; rows: number; width: number; height: number } {
  const { vertical, sharing, volume } = options;
  const cols = vertical ? 4 : 6;
  // Vertical: anchor, display (2), sliders and reset, and sharing (2) or the volume.
  const rows = vertical ? 5 + (sharing ? 2 : volume ? 1 : 0) : sharing || volume ? 4 : 3;
  return { cols, rows, width: unitSpan(cols) + GAP * 2, height: unitSpan(rows) + GAP * 2 };
}

/** A tile's contents under a heading; `children` are cells below track 0. */
function Section({ label, tracks, cols = 1, showGuides, children }: {
  label: string;
  tracks: number;
  cols?: number;
  showGuides: boolean;
  children: React.ReactNode;
}) {
  return (
    <Grid cols={cols} rows={tracks} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
      <Cell
        col={0}
        row={0}
        colSpan={cols}
        flexDirection="row"
        justifyContent="flex-start"
        paddingX={12}
      >
        <Text color={COLOR.inkSoft} fontSize={18}>{label}</Text>
      </Cell>
      {children}
    </Grid>
  );
}

export function DisplaySettingsPanel({
  orientation = "horizontal",
  anchorLabel,
  anchorOptions,
  selectedAnchorId,
  onSelectAnchor,
  opacity,
  onChangeOpacity,
  curvature,
  onChangeCurvature,
  showLaserMouse = true,
  laserMouse,
  onChangeLaserMouse,
  autoHide,
  onChangeAutoHide,
  hqQuad = false,
  onChangeHqQuad,
  showSharing = true,
  shared = false,
  onChangeShared,
  sharedInWorld = false,
  shareSound = false,
  onChangeShareSound,
  allowRemoteControl = false,
  onChangeAllowRemoteControl,
  volume,
  onChangeVolume,
  onResetPose,
  pixelSize = 0.001,
  pointerEventsType = "all",
  showGuides = false,
}: DisplaySettingsPanelProps) {
  const vertical = orientation === "vertical";
  const hasVolume = !showSharing && volume !== undefined;
  const { cols, rows, width, height } = displaySettingsPanelSize({
    vertical,
    sharing: showSharing,
    volume: hasVolume,
  });

  const anchor = (
    <Section
      label={anchorLabel}
      tracks={TILE_TRACKS}
      cols={anchorOptions.length}
      showGuides={showGuides}
    >
      {anchorOptions.map(({ id, label }, index) => {
        const selected = id === selectedAnchorId;
        return (
          <Cell
            key={id}
            col={index}
            row={1}
            rowSpan={TILE_TRACKS - 1}
            surface={selected ? "accent" : "well"}
            onClick={() => onSelectAnchor(id)}
          >
            <Text color={selected ? COLOR.onAccent : COLOR.ink} fontSize={vertical ? 17 : 20}>
              {label}
            </Text>
          </Cell>
        );
      })}
    </Section>
  );

  const sliders = (
    <Grid cols={1} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
      <Cell col={0} row={0}>
        <GridSlider
          label="Opacity"
          value={opacity}
          min={0.2}
          max={1}
          step={0.05}
          formatValue={(v) =>
            `${Math.round(v * 100)}%`}
          onChange={onChangeOpacity}
        />
      </Cell>
      <Cell col={0} row={1}>
        <GridSlider
          label="Curve"
          value={curvature}
          min={0}
          max={0.35}
          step={0.05}
          formatValue={(v) =>
            v <= 0.001 ? "Flat" : `${Math.round(v * 100)}%`}
          onChange={onChangeCurvature}
        />
      </Cell>
    </Grid>
  );

  const sharing = (
    <Section label="Sharing" tracks={TALL_TILE_TRACKS} showGuides={showGuides}>
      {/* Sound and control are only a question once it is shared. */}
      <Cell col={0} row={1} rowSpan={shared ? 3 : TALL_TILE_TRACKS - 1}>
        <GridToggle
          label="Share screen"
          icon={
            <SharePlaceIcon
              inWorld={sharedInWorld}
              size={26}
              color={shared ? COLOR.accent : COLOR.inkDim}
            />
          }
          value={shared}
          onChange={(next) => onChangeShared?.(next)}
        />
      </Cell>
      {shared && (
        <Cell col={0} row={4} rowSpan={3}>
          <GridToggle
            label="Share PC audio"
            value={shareSound}
            onChange={(next) => onChangeShareSound?.(next)}
          />
        </Cell>
      )}
      {shared && (
        <Cell col={0} row={7} rowSpan={3}>
          <GridToggle
            label="Allow remote control"
            value={allowRemoteControl}
            onChange={(next) => onChangeAllowRemoteControl?.(next)}
          />
        </Cell>
      )}
    </Section>
  );

  const volumeSection = (
    <Section label="Everything shared from this PC" tracks={TILE_TRACKS} showGuides={showGuides}>
      <Cell col={0} row={1} rowSpan={TILE_TRACKS - 1}>
        <GridSlider
          label="Volume"
          value={volume ?? 1}
          min={0}
          max={1}
          step={0.05}
          formatValue={(v) =>
            v === 0 ? "Muted" : `${Math.round(v * 100)}%`}
          onChange={(next) =>
            onChangeVolume?.(next)}
        />
      </Cell>
    </Section>
  );

  const displaySection = (
    <Section label="Display" tracks={TALL_TILE_TRACKS} showGuides={showGuides}>
      <Cell
        col={0}
        row={1}
        rowSpan={3}
        surface={showLaserMouse ? "none" : "well"}
      >
        {showLaserMouse
          ? (
            <GridToggle
              label="Use laser as mouse"
              value={laserMouse}
              onChange={onChangeLaserMouse}
            />
          )
          : <Text color={COLOR.inkDim} fontSize={18}>View only</Text>}
      </Cell>
      <Cell col={0} row={4} rowSpan={3}>
        <GridToggle label="Hide when looking away" value={autoHide} onChange={onChangeAutoHide} />
      </Cell>
      <Cell col={0} row={7} rowSpan={3}>
        <GridToggle
          label="High quality mode"
          value={hqQuad}
          onChange={(next) => onChangeHqQuad?.(next)}
        />
      </Cell>
    </Section>
  );

  const tile = (
    [col, row, colSpan, rowSpan]: [number, number, number, number],
    content: React.ReactNode,
  ) => <Cell col={col} row={row} colSpan={colSpan} rowSpan={rowSpan} surface="tile">{content}
  </Cell>;
  const reset = ([col, row, colSpan]: [number, number, number]) => (
    <Cell
      col={col}
      row={row}
      colSpan={colSpan}
      surface="tile"
      hoverGrow={false}
      flexDirection="row"
      gap={14}
      onClick={onResetPose}
    >
      <Icon name="refresh" size={36} color={COLOR.ink} />
      <Text color={COLOR.ink} fontSize={20}>Reset rotation and size</Text>
    </Cell>
  );

  // Vertical: where the tiles under sharing (or the volume) start.
  const below = showSharing ? 3 : hasVolume ? 2 : 1;
  return (
    <Grid
      cols={cols}
      rows={rows}
      width={width}
      height={height}
      gap={GAP}
      padding={GAP}
      radius={RADIUS.shell}
      pixelSize={pixelSize}
      pointerEventsType={pointerEventsType}
      pointerEventsOrder={20}
      showGuides={showGuides}
    >
      {tile([0, 0, cols, 1], anchor)}
      {vertical
        ? (
          <>
            {showSharing && tile([0, 1, 4, 2], sharing)}
            {hasVolume && tile([0, 1, 4, 1], volumeSection)}
            {tile([0, below, 4, 2], displaySection)}
            {tile([0, below + 2, 4, 1], sliders)}
            {reset([0, below + 3, 4])}
          </>
        )
        : (
          <>
            {showSharing && tile([0, 1, 3, 2], sharing)}
            {hasVolume && tile([0, 1, 3, 1], volumeSection)}
            {tile([3, 1, 3, 2], displaySection)}
            {tile([0, showSharing ? 3 : hasVolume ? 2 : 1, 3, 1], sliders)}
            {showSharing ? reset([3, 3, 3]) : hasVolume ? reset([0, 3, 6]) : reset([0, 2, 3])}
          </>
        )}
    </Grid>
  );
}
