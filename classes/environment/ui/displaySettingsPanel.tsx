/**
 * Display settings panel built 100% on PetPlay's recursive `<Grid>` / `<Cell>` system.
 *
 * Adapts to the toolbar's docked edge via `orientation`:
 * - `"horizontal"` (default, for `above`/`below` toolbars): wide low-profile 6 × 3 grid (784 × 400).
 * - `"vertical"` (for `left`/`right` side toolbars): compact 4 × 5 grid (528 × 656, or 4 × 4 without sharing).
 */
import React from "react";
import type { AllowedPointerEventsType } from "@pmndrs/pointer-events";
import { Text } from "./text.tsx";
import { Cell, Grid } from "./grid.tsx";
import { GridOptionSection, GridSlider, GridToggle } from "./gridControls.tsx";
import { SharePlaceIcon } from "../sharePlaceIcon.tsx";
import { COLOR, GAP, INNER_GAP, RADIUS, unitSpan } from "./tokens.ts";

export type DisplaySettingsPanelProps = {
  /** `"horizontal"` (6×3) above/below a display, `"vertical"` (4×5) beside a display. */
  orientation?: "horizontal" | "vertical";
  feeds: ReadonlyArray<{ id: string; name: string; kind?: "monitor" | "window" }>;
  selectedFeedId: string | null;
  onSelectFeed: (id: string) => void;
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
  grabOutline: boolean;
  onChangeGrabOutline: (next: boolean) => void;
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

export function DisplaySettingsPanel({
  orientation = "horizontal",
  feeds,
  selectedFeedId,
  onSelectFeed,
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
  grabOutline,
  onChangeGrabOutline,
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
  const screenFeeds = feeds.filter((f) => f.kind !== "window");
  const windowFeeds = feeds.filter((f) => f.kind === "window");
  const selectedIsWindow = windowFeeds.some((f) => f.id === selectedFeedId);
  const [feedTab, setFeedTab] = React.useState<"screens" | "windows">(
    selectedIsWindow ? "windows" : "screens",
  );
  const [page, setPage] = React.useState(0);
  const activeTab = windowFeeds.length === 0 ? "screens" : feedTab;
  const tabFeeds = activeTab === "windows" ? windowFeeds : screenFeeds;
  const pageSize = 3;
  const pageCount = Math.max(1, Math.ceil(tabFeeds.length / pageSize));
  const clampedPage = Math.min(page, pageCount - 1);
  const visibleFeeds = tabFeeds.length <= 4
    ? tabFeeds
    : tabFeeds.slice(clampedPage * pageSize, (clampedPage + 1) * pageSize);

  const vertical = orientation === "vertical";
  const cols = vertical ? 4 : 6;
  const rows = vertical ? (showSharing || volume !== undefined ? 5 : 4) : 3;
  const panelWidth = unitSpan(cols) + GAP * 2;
  const panelHeight = unitSpan(rows) + GAP * 2;

  const feedContent = windowFeeds.length === 0 && tabFeeds.length <= 4
    ? (
      <GridOptionSection
        label="Feed"
        value={selectedFeedId}
        onChange={onSelectFeed}
        showGuides={showGuides}
        options={tabFeeds.map((f) => ({ value: f.id, label: f.name }))}
      />
    )
    : (
      <Grid cols={1} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
        <Cell col={0} row={0}>
          <Grid
            cols={windowFeeds.length > 0 ? 4 : 1}
            rows={1}
            gap={INNER_GAP}
            padding={0}
            showGuides={showGuides}
          >
            <Cell
              col={0}
              row={0}
              colSpan={windowFeeds.length > 0 ? 2 : 1}
              flexDirection="row"
              justifyContent="flex-start"
              paddingX={12}
            >
              <Text color={COLOR.inkDim} fontSize={18}>
                {tabFeeds.length > 4 ? `Feed (${clampedPage + 1}/${pageCount})` : "Feed"}
              </Text>
            </Cell>
            {windowFeeds.length > 0
              ? (
                <>
                  <Cell
                    col={2}
                    row={0}
                    shape="round"
                    surface={activeTab === "screens" ? "accent" : "outline"}
                    onClick={() => {
                      setFeedTab("screens");
                      setPage(0);
                    }}
                  >
                    <Text
                      color={activeTab === "screens" ? COLOR.onAccent : COLOR.ink}
                      fontSize={14}
                    >
                      Screens
                    </Text>
                  </Cell>
                  <Cell
                    col={3}
                    row={0}
                    shape="round"
                    surface={activeTab === "windows" ? "accent" : "outline"}
                    onClick={() => {
                      setFeedTab("windows");
                      setPage(0);
                    }}
                  >
                    <Text
                      color={activeTab === "windows" ? COLOR.onAccent : COLOR.ink}
                      fontSize={14}
                    >
                      Windows
                    </Text>
                  </Cell>
                </>
              )
              : null}
          </Grid>
        </Cell>
        <Cell col={0} row={1}>
          <Grid
            cols={tabFeeds.length > 4 ? visibleFeeds.length + 2 : Math.max(1, visibleFeeds.length)}
            rows={1}
            gap={INNER_GAP}
            padding={0}
            showGuides={showGuides}
          >
            {tabFeeds.length > 4
              ? (
                <Cell
                  col={0}
                  row={0}
                  shape="round"
                  surface="outline"
                  onClick={() => setPage((p) => (p - 1 + pageCount) % pageCount)}
                >
                  <Text color={COLOR.ink} fontSize={16}>‹</Text>
                </Cell>
              )
              : null}
            {visibleFeeds.map((f, idx) => {
              const selected = f.id === selectedFeedId;
              return (
                <Cell
                  key={f.id}
                  col={tabFeeds.length > 4 ? idx + 1 : idx}
                  row={0}
                  shape="round"
                  surface={selected ? "accent" : "outline"}
                  onClick={() => onSelectFeed(f.id)}
                >
                  <Text
                    color={selected ? COLOR.onAccent : COLOR.ink}
                    fontSize={visibleFeeds.length >= 3
                      ? (vertical ? 14 : 13)
                      : (vertical ? 16 : 15)}
                  >
                    {f.name}
                  </Text>
                </Cell>
              );
            })}
            {tabFeeds.length > 4
              ? (
                <Cell
                  col={visibleFeeds.length + 1}
                  row={0}
                  shape="round"
                  surface="outline"
                  onClick={() => setPage((p) => (p + 1) % pageCount)}
                >
                  <Text color={COLOR.ink} fontSize={16}>›</Text>
                </Cell>
              )
              : null}
          </Grid>
        </Cell>
      </Grid>
    );

  const anchorContent = (
    <GridOptionSection
      label={anchorLabel}
      value={selectedAnchorId}
      onChange={onSelectAnchor}
      showGuides={showGuides}
      options={anchorOptions.map((o) => ({ value: o.id, label: o.label }))}
    />
  );

  const slidersContent = (
    <Grid cols={1} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
      <Cell col={0} row={0} shape="round">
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
      <Cell col={0} row={1} shape="round">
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

  const sharingContent = showSharing
    ? (
      <Grid cols={2} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
        <Cell col={0} row={0} colSpan={2} rowSpan={shared ? 1 : 2} shape="round">
          <GridToggle
            label="Share with people here"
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
        {shared
          ? (
            <>
              <Cell col={0} row={1} shape="round">
                <GridToggle
                  label="PC sound"
                  value={shareSound}
                  onChange={(next) => onChangeShareSound?.(next)}
                />
              </Cell>
              <Cell col={1} row={1} shape="round">
                <GridToggle
                  label="Control"
                  value={allowRemoteControl}
                  onChange={(next) => onChangeAllowRemoteControl?.(next)}
                />
              </Cell>
            </>
          )
          : null}
      </Grid>
    )
    : volume !== undefined
    ? (
      <Grid cols={1} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
        <Cell col={0} row={0} shape="round">
          <GridSlider
            label="Volume"
            value={volume}
            min={0}
            max={1}
            step={0.05}
            formatValue={(v) => v === 0 ? "Muted" : `${Math.round(v * 100)}%`}
            onChange={(next) => onChangeVolume?.(next)}
          />
        </Cell>
        <Cell col={0} row={1} paddingX={8}>
          <Text color={COLOR.ink} fontSize={13}>Everything shared from this PC</Text>
        </Cell>
      </Grid>
    )
    : null;

  const laserMouseCell = (col: number, row: number) =>
    showLaserMouse
      ? (
        <Cell col={col} row={row} shape="round">
          <GridToggle
            label="Laser mouse"
            value={laserMouse}
            onChange={onChangeLaserMouse}
          />
        </Cell>
      )
      : (
        <Cell col={col} row={row} shape="round" surface="outline">
          <Text color={COLOR.inkDim} fontSize={15}>View only</Text>
        </Cell>
      );

  return (
    <Grid
      cols={cols}
      rows={rows}
      width={panelWidth}
      height={panelHeight}
      gap={GAP}
      padding={GAP}
      radius={RADIUS.shell}
      pixelSize={pixelSize}
      pointerEventsType={pointerEventsType}
      pointerEventsOrder={20}
      showGuides={showGuides}
    >
      {vertical
        ? (
          <>
            <Cell col={0} row={0} colSpan={4} rowSpan={1} surface="tile">{feedContent}</Cell>
            <Cell col={0} row={1} colSpan={4} rowSpan={1} surface="tile">{anchorContent}</Cell>
            <Cell col={0} row={2} colSpan={4} rowSpan={1} surface="tile">{slidersContent}</Cell>
            <Cell col={0} row={3} colSpan={4} rowSpan={1} surface="tile">
              <Grid cols={2} rows={3} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
                {laserMouseCell(0, 0)}
                <Cell col={1} row={0} shape="round">
                  <GridToggle label="Auto-hide" value={autoHide} onChange={onChangeAutoHide} />
                </Cell>
                <Cell col={0} row={1} shape="round">
                  <GridToggle
                    label="Show outline"
                    value={grabOutline}
                    onChange={onChangeGrabOutline}
                  />
                </Cell>
                <Cell col={1} row={1} shape="round" surface="outline" onClick={onResetPose}>
                  <Text color={COLOR.ink} fontSize={16}>Reset position</Text>
                </Cell>
                <Cell col={0} row={2} shape="round">
                  <GridToggle
                    label="HQ mode"
                    value={hqQuad}
                    onChange={(next) => onChangeHqQuad?.(next)}
                  />
                </Cell>
                <Cell col={1} row={2} flexDirection="row" justifyContent="flex-start" paddingX={8}>
                  <Text color={COLOR.inkDim} fontSize={13}>Crisp overlay</Text>
                </Cell>
              </Grid>
            </Cell>
            {sharingContent
              ? (
                <Cell col={0} row={4} colSpan={4} rowSpan={1} surface="tile">
                  {sharingContent}
                </Cell>
              )
              : null}
          </>
        )
        : (
          <>
            <Cell col={0} row={0} colSpan={3} rowSpan={1} surface="tile">{feedContent}</Cell>
            <Cell col={3} row={0} colSpan={3} rowSpan={1} surface="tile">{slidersContent}</Cell>
            <Cell col={0} row={1} colSpan={4} rowSpan={1} surface="tile">{anchorContent}</Cell>
            <Cell col={4} row={1} colSpan={2} rowSpan={1} surface="tile">
              <Grid cols={1} rows={2} gap={INNER_GAP} padding={INNER_GAP} showGuides={showGuides}>
                <Cell col={0} row={0} shape="round">
                  <GridToggle label="Auto-hide" value={autoHide} onChange={onChangeAutoHide} />
                </Cell>
                <Cell col={0} row={1} shape="round" surface="outline" onClick={onResetPose}>
                  <Text color={COLOR.ink} fontSize={16}>Reset position</Text>
                </Cell>
              </Grid>
            </Cell>
            {sharingContent
              ? (
                <>
                  <Cell col={0} row={2} colSpan={3} rowSpan={1} surface="tile">
                    <Grid
                      cols={2}
                      rows={2}
                      gap={INNER_GAP}
                      padding={INNER_GAP}
                      showGuides={showGuides}
                    >
                      {laserMouseCell(0, 0)}
                      <Cell col={1} row={0} shape="round">
                        <GridToggle
                          label="Show outline"
                          value={grabOutline}
                          onChange={onChangeGrabOutline}
                        />
                      </Cell>
                      <Cell col={0} row={1} shape="round">
                        <GridToggle
                          label="HQ mode"
                          value={hqQuad}
                          onChange={(next) => onChangeHqQuad?.(next)}
                        />
                      </Cell>
                      <Cell
                        col={1}
                        row={1}
                        flexDirection="row"
                        justifyContent="flex-start"
                        paddingX={8}
                      >
                        <Text color={COLOR.inkDim} fontSize={12}>Crisp overlay</Text>
                      </Cell>
                    </Grid>
                  </Cell>
                  <Cell col={3} row={2} colSpan={3} rowSpan={1} surface="tile">
                    {sharingContent}
                  </Cell>
                </>
              )
              : (
                <Cell col={0} row={2} colSpan={6} rowSpan={1} surface="tile">
                  <Grid
                    cols={3}
                    rows={1}
                    gap={INNER_GAP}
                    padding={INNER_GAP}
                    showGuides={showGuides}
                  >
                    {laserMouseCell(0, 0)}
                    <Cell col={1} row={0} shape="round">
                      <GridToggle
                        label="Show outline"
                        value={grabOutline}
                        onChange={onChangeGrabOutline}
                      />
                    </Cell>
                    <Cell col={2} row={0} shape="round">
                      <GridToggle
                        label="HQ mode"
                        value={hqQuad}
                        onChange={(next) => onChangeHqQuad?.(next)}
                      />
                    </Cell>
                  </Grid>
                </Cell>
              )}
          </>
        )}
    </Grid>
  );
}
