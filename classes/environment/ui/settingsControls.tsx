/**
 * The building blocks of a Settings page, on the recursive `<Grid>` / `<Cell>` system
 * (`grid.tsx`). Mods use them for their own pages (`docs/modding/README.md`).
 *
 * A page is a fixed 2 × 6 grid ({@link SettingsPage}): every page has the same row height and
 * rhythm, and unused rows stay empty. A setting is one {@link SettingCell}: a tile spanning one
 * or both columns, with its title and a one-line hint on the left and its control on the right.
 * Inside the tile is another grid, 5 columns per page column (so a column is about 70 px in a
 * half-width and a full-width tile alike), and the control takes `controlCols` of them.
 *
 * Every control fills the cell it is given, so its size and corner radius come from the grid
 * (shell 44 → tile 28 → setting 20 → control 12 → option 8), never from a number of its own:
 * filled, concentric rounded rectangles like the wrist menu's tiles. Only the switch is a pill.
 * Text never overflows its cell: it is cut to the width it has and ends in "..." (the default
 * font is ASCII only, `text.tsx`).
 *
 * Colour follows `tokens.ts`: accent is what is in effect (a switch that is on, the selected
 * option, the primary action), so nothing that is off or unselected is ever yellow.
 */
import React, { useContext, useEffect, useSyncExternalStore } from "react";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { measureMsdfTextNow } from "../../../submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { drawableText, Text } from "./text.tsx";
import { Icon } from "./icons.tsx";
import { Cell, Grid, useCellRect } from "./grid.tsx";
import { GridSlider } from "./gridControls.tsx";
import { COLOR, INNER_GAP, OUTLINE_WIDTH } from "./tokens.ts";
import { settingsIndex, SettingsPageContext } from "./settingsSearch.ts";
import { SPRING_SNAPPY, useSpringColor, useSpringSignal } from "./motion.ts";
import { truncateTextSync } from "./wrapText.ts";

export const SETTINGS_PAGE_COLS = 2;
export const SETTINGS_PAGE_ROWS = 6;
/** Columns of a setting tile's inner grid per page column it spans. */
const INNER_COLS_PER_SPAN = 5;

export const TITLE_SIZE = 20;
export const HINT_SIZE = 16;
const CONTROL_TEXT_SIZE = 16;
const TEXT_INSET = 12;

/** One line of text cut to `width` with an ellipsis. */
export function FitText({
  children,
  width,
  fontSize = HINT_SIZE,
  color = COLOR.ink,
}: {
  children: string;
  width: number;
  fontSize?: number;
  color?: string;
}) {
  const text = drawableText(children.replaceAll("\n", " "));
  // Before the font has loaded, an estimate; the cut is redone when this renders again.
  const measure = (line: string) =>
    measureMsdfTextNow(line, fontSize)?.width ?? line.length * fontSize * 0.55;
  return (
    <Text color={color} fontSize={fontSize}>
      {truncateTextSync(text, Math.max(0, width), measure, "...")}
    </Text>
  );
}

/** {@link FitText} as wide as the enclosing cell, less `inset` on each side. */
export function CellText({
  children,
  fontSize = CONTROL_TEXT_SIZE,
  color = COLOR.ink,
  inset = 8,
}: {
  children: string;
  fontSize?: number;
  color?: string;
  inset?: number;
}) {
  const rect = useCellRect();
  return (
    <FitText width={(rect?.width ?? 0) - inset * 2} fontSize={fontSize} color={color}>
      {children}
    </FitText>
  );
}

/** A Settings page: the fixed 2 × 6 grid its {@link SettingCell}s go in. */
export function SettingsPage(
  { showGuides = false, children }: { showGuides?: boolean; children?: React.ReactNode },
) {
  return (
    <Grid
      cols={SETTINGS_PAGE_COLS}
      rows={SETTINGS_PAGE_ROWS}
      padding={0}
      showGuides={showGuides}
    >
      {children}
    </Grid>
  );
}

export type SettingCellProps = {
  row: number;
  /** 0 or 1; a full-width cell starts at 0. */
  col?: number;
  /** Page columns spanned: 2 (full width, the default) or 1. */
  span?: 1 | 2;
  title: string;
  /** One short line under the title. Keep it short: it is cut to fit. */
  hint?: string | null;
  /** `danger` for a hint that reports a problem. */
  hintTone?: "dim" | "danger";
  /** Inner columns (about 70 px each) the control takes; 5 per page column spanned. */
  controlCols?: number;
  /** Makes the whole tile one button (switches). */
  onClick?: () => void;
  disabled?: boolean;
  /** The control, drawn filling its cell. */
  children?: React.ReactNode;
};

/** Makes the setting searchable, and outlines it when it was just picked from the results. */
function SearchMark({ title, hint }: { title: string; hint: string }) {
  const page = useContext(SettingsPageContext);
  const rect = useCellRect();
  const pointedOut = useSyncExternalStore(
    settingsIndex.subscribe,
    () => page != null && settingsIndex.isPointedOut(page, title),
  );
  useEffect(() => {
    if (page != null) return settingsIndex.add({ page, title, hint });
  }, [page, title, hint]);
  if (!pointedOut || !rect) return null;
  return (
    <Container
      positionType="absolute"
      positionLeft={0}
      positionTop={0}
      width={rect.width}
      height={rect.height}
      borderRadius={rect.radius}
      borderWidth={OUTLINE_WIDTH}
      borderColor={COLOR.accent}
      pointerEvents="none"
    />
  );
}

export function SettingCell({
  row,
  col = 0,
  span = 2,
  title,
  hint,
  hintTone = "dim",
  controlCols = 4,
  onClick,
  disabled = false,
  children,
}: SettingCellProps) {
  const cols = INNER_COLS_PER_SPAN * span;
  const control = children == null || children === false
    ? 0
    : Math.max(1, Math.min(cols - 1, controlCols));
  return (
    <Cell
      col={col}
      row={row}
      colSpan={span}
      surface="tile"
      hoverGrow={false}
      disabled={disabled}
      onClick={onClick}
    >
      <Grid cols={cols} rows={1} padding={INNER_GAP} gap={INNER_GAP / 2}>
        <Cell
          col={0}
          row={0}
          colSpan={cols - control}
          flexDirection="column"
          alignItems="flex-start"
          justifyContent="center"
          paddingX={TEXT_INSET}
          gap={2}
        >
          {/* Fixed line boxes, so every tile puts its title and hint at the same heights. */}
          <Container height={TITLE_SIZE + 4} alignItems="center" flexDirection="row">
            <CellText
              fontSize={TITLE_SIZE}
              inset={TEXT_INSET}
              color={disabled ? COLOR.inkDim : COLOR.ink}
            >
              {title}
            </CellText>
          </Container>
          {hint
            ? (
              <Container height={HINT_SIZE + 4} alignItems="center" flexDirection="row">
                <CellText
                  fontSize={HINT_SIZE}
                  inset={TEXT_INSET}
                  color={hintTone === "danger" ? COLOR.dangerBright : COLOR.inkDim}
                >
                  {hint}
                </CellText>
              </Container>
            )
            : null}
        </Cell>
        {control > 0 && (
          <Cell col={cols - control} row={0} colSpan={control}>
            {children}
          </Cell>
        )}
      </Grid>
      <SearchMark title={title} hint={hint ?? ""} />
    </Cell>
  );
}

const SWITCH_WIDTH = 56;
const SWITCH_HEIGHT = 32;
const KNOB = 24;

/**
 * An on/off switch: accent with a dark knob at the right when on, a dark track with a grey knob
 * at the left when off. Clicks go to the tile around it ({@link ToggleSetting}) unless
 * `onChange` is given.
 */
export function Switch({
  value,
  disabled = false,
  onChange,
}: {
  value: boolean;
  disabled?: boolean;
  onChange?: (next: boolean) => void;
}) {
  const on = value && !disabled;
  const track = useSpringColor(on ? COLOR.accent : COLOR.ground, SPRING_SNAPPY);
  const knobColor = useSpringColor(
    on ? COLOR.onAccent : disabled ? COLOR.tileHi : COLOR.inkDim,
    SPRING_SNAPPY,
  );
  const inset = (SWITCH_HEIGHT - KNOB) / 2;
  const knobLeft = useSpringSignal(value ? SWITCH_WIDTH - KNOB - inset : inset, SPRING_SNAPPY);
  return (
    <Container
      width={SWITCH_WIDTH}
      height={SWITCH_HEIGHT}
      borderRadius={SWITCH_HEIGHT / 2}
      backgroundColor={track}
      backgroundOpacity={1}
      positionType="relative"
      onClick={onChange && !disabled
        ? (event: unknown) => {
          (event as { stopPropagation?: () => void } | null)?.stopPropagation?.();
          onChange(!value);
        }
        : undefined}
    >
      <Container
        pointerEvents="none"
        positionType="absolute"
        positionTop={inset}
        positionLeft={knobLeft.value}
        width={KNOB}
        height={KNOB}
        borderRadius={KNOB / 2}
        backgroundColor={knobColor}
        backgroundOpacity={1}
      />
    </Container>
  );
}

/** A setting that is on or off: the whole tile flips it. */
export function ToggleSetting({
  value,
  onChange,
  disabled,
  ...cell
}: Omit<SettingCellProps, "onClick" | "children" | "controlCols"> & {
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <SettingCell
      {...cell}
      disabled={disabled}
      controlCols={1}
      onClick={disabled ? undefined : () => onChange(!value)}
    >
      <Switch value={value} disabled={disabled} />
    </SettingCell>
  );
}

/** One of a few options, side by side in a well; the selected one is accent. */
export function Choice<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T | null;
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  return (
    <Grid cols={1} rows={1} padding={0}>
      <Cell col={0} row={0} surface="well">
        <Grid cols={Math.max(1, options.length)} rows={1} padding={4} gap={4}>
          {options.map((option, index) => {
            const selected = option.value === value;
            return (
              <Cell
                key={option.value}
                col={index}
                row={0}
                surface={selected ? "accent" : "none"}
                hoverGrow={false}
                disabled={disabled && !selected}
                onClick={selected || disabled ? undefined : () => onChange(option.value)}
              >
                <CellText color={selected ? COLOR.onAccent : COLOR.inkDim}>
                  {option.label}
                </CellText>
              </Cell>
            );
          })}
        </Grid>
      </Cell>
    </Grid>
  );
}

/** A real slider: click or drag anywhere on the track. */
export function Slider({
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (next: number) => void;
}) {
  return (
    <GridSlider
      value={value}
      min={min}
      max={max}
      step={step}
      formatValue={format}
      onChange={onChange}
    />
  );
}

/** A slider over a list of values, one notch per value. */
export function StepSlider<T>({
  steps,
  value,
  format,
  onChange,
}: {
  steps: readonly T[];
  value: T;
  format: (value: T) => string;
  onChange: (next: T) => void;
}) {
  const at = Math.max(0, steps.indexOf(value));
  return (
    <GridSlider
      value={at}
      min={0}
      max={Math.max(1, steps.length - 1)}
      step={1}
      formatValue={() => format(steps[at]!)}
      onChange={(index) => {
        const next = steps[Math.round(index)];
        if (next !== undefined && next !== value) onChange(next);
      }}
    />
  );
}

export type ButtonSpec = {
  label: string;
  /** `accent`: the primary action; `danger`: destructive; `plain` (default): anything else. */
  tone?: "plain" | "accent" | "danger";
  disabled?: boolean;
  onClick: () => void;
};

/** Buttons side by side, equal widths: filled like the wrist menu's tiles, on the well colour. */
export function Buttons({ buttons }: { buttons: ReadonlyArray<ButtonSpec | null | false> }) {
  const shown = buttons.filter((button): button is ButtonSpec => Boolean(button));
  return (
    <Grid cols={Math.max(1, shown.length)} rows={1} padding={0} gap={INNER_GAP}>
      {shown.map((button, index) => {
        const tone = button.tone ?? "plain";
        const ink = button.disabled
          ? COLOR.inkDim
          : tone === "accent"
          ? COLOR.onAccent
          : tone === "danger"
          ? COLOR.onDanger
          : COLOR.ink;
        return (
          <Cell
            key={`${index}:${button.label}`}
            col={index}
            row={0}
            surface={tone === "plain" ? "well" : tone}
            disabled={button.disabled}
            onClick={button.disabled ? undefined : button.onClick}
          >
            <CellText color={ink}>{button.label}</CellText>
          </Cell>
        );
      })}
    </Grid>
  );
}

/** Steps through a list it cannot show at once: ‹ value ›. */
export function Cycler({
  label,
  onPrevious,
  onNext,
  disabled = false,
}: {
  label: string;
  onPrevious: () => void;
  onNext: () => void;
  disabled?: boolean;
}) {
  const ink = disabled ? COLOR.inkDim : COLOR.ink;
  return (
    <Grid cols={1} rows={1} padding={0}>
      <Cell col={0} row={0} surface="well">
        <Grid cols={5} rows={1} padding={4} gap={4}>
          <Cell col={0} row={0} disabled={disabled} onClick={disabled ? undefined : onPrevious}>
            <Icon name="arrow_back" size={22} color={ink} />
          </Cell>
          <Cell col={1} row={0} colSpan={3}>
            <CellText color={ink}>{label}</CellText>
          </Cell>
          <Cell col={4} row={0} disabled={disabled} onClick={disabled ? undefined : onNext}>
            <Icon name="arrow_forward" size={22} color={ink} />
          </Cell>
        </Grid>
      </Cell>
    </Grid>
  );
}

/** A read-only value, right-aligned. */
export function Value({ children }: { children: string }) {
  const rect = useCellRect();
  return (
    <Container
      width={rect?.width ?? 0}
      height={rect?.height ?? 0}
      flexDirection="row"
      alignItems="center"
      justifyContent="flex-end"
      paddingX={TEXT_INSET}
    >
      <FitText width={(rect?.width ?? 0) - TEXT_INSET * 2} fontSize={TITLE_SIZE}>
        {children}
      </FitText>
    </Container>
  );
}

/** A status word: accent when good, danger when broken, a plain well otherwise. */
export function Badge(
  { label, tone = "muted" }: { label: string; tone?: "accent" | "danger" | "muted" },
) {
  const ink = tone === "accent"
    ? COLOR.onAccent
    : tone === "danger"
    ? COLOR.onDanger
    : COLOR.inkDim;
  return (
    <Grid cols={1} rows={1} padding={0}>
      <Cell col={0} row={0} surface={tone === "muted" ? "well" : tone}>
        <CellText color={ink}>{label}</CellText>
      </Cell>
    </Grid>
  );
}
