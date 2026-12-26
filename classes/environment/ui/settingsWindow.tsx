/**
 * The Settings window, on PetPlay's recursive `<Grid>` / `<Cell>` system (`grid.tsx`).
 *
 * Opens as its own window (8 × 5 grid units, 1040 × 656 px) from the wrist menu's Settings
 * button. Root grid:
 *   - cols 0..1, rows 0..4: the category list
 *   - cols 2..6, row 0: the category's name
 *   - col 7, row 0: close
 *   - cols 2..7, rows 1..4: the page, a fixed 2 × 6 grid of settings (`settingsControls.tsx`)
 *
 * A page is built from `SettingCell` and the controls next to it, so every page has the same
 * row height, type sizes, radii and colours. Mods add categories with the same parts
 * (`classes/mods/contributions.ts`).
 */
import React, { useCallback, useEffect, useState } from "react";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { Cell, Grid } from "./grid.tsx";
import { COLOR, GAP, INNER_GAP, RADIUS, unitSpan } from "./tokens.ts";
import {
  Buttons,
  CellText,
  Choice,
  SettingCell,
  SettingsPage,
  Slider,
  StepSlider,
  ToggleSetting,
} from "./settingsControls.tsx";
import { InstallPage } from "./settingsInstallPage.tsx";
import {
  getSetting,
  type OverlayPresentMode,
  setSetting,
  type SettingKey,
  type Settings,
  useSetting,
} from "../../settings.ts";
import {
  baseEyeSize,
  RENDER_SCALE_STEPS,
  scaledEyeSize,
  setRenderScale,
  useRenderResolution,
} from "../../renderResolution.ts";
import { experimentalTextRenderersShown } from "../../textRenderingSettings.ts";
import { resetPlayspace } from "../../playspaceMover.ts";
import {
  addWorkspaceLayoutOutput,
  assignWorkspaceLayoutOutput,
  loadLayoutSlot,
  saveLayoutSlot,
  useWorkspaceLayoutSnapshot,
} from "../workspaceLayoutStore.ts";
import { settingsCategories } from "../../mods/contributions.ts";
import { placeAfter } from "../../mods/registry.ts";
import { listMods, rescanMods, userModsDir } from "../../mods/catalog.ts";
import { useModStates } from "../../mods/modStates.ts";
import { PostMan, System } from "../../../submodules/stageforge/mod.ts";
import { pushToast } from "../toastStore.ts";

export const SETTINGS_WINDOW_COLS = 8;
export const SETTINGS_WINDOW_ROWS = 5;
export const SETTINGS_WINDOW_WIDTH = unitSpan(SETTINGS_WINDOW_COLS) + GAP * 2;
export const SETTINGS_WINDOW_HEIGHT = unitSpan(SETTINGS_WINDOW_ROWS) + GAP * 2;

export type SettingsCategoryId =
  | "general"
  | "notifications"
  | "wrist"
  | "displays"
  | "layouts"
  | "keyboard"
  | "text"
  | "multiplayer"
  | "mods"
  | "install"
  /** A mod's category (`classes/mods/contributions.ts`). */
  | (string & {});

const CATEGORIES: ReadonlyArray<{ id: SettingsCategoryId; label: string; icon: IconName }> = [
  { id: "general", label: "General", icon: "tune" },
  { id: "notifications", label: "Notifications", icon: "notifications" },
  { id: "wrist", label: "Wrist", icon: "layers" },
  { id: "displays", label: "Displays", icon: "desktop_windows" },
  { id: "layouts", label: "Layouts", icon: "grid_view" },
  { id: "keyboard", label: "Keyboard", icon: "keyboard" },
  { id: "text", label: "Text", icon: "visibility" },
  { id: "multiplayer", label: "Multiplayer", icon: "link" },
  { id: "mods", label: "Mods", icon: "add" },
  { id: "install", label: "Install", icon: "save" },
];

export type SettingsWindowProps = {
  initialCategory?: SettingsCategoryId;
  pixelSize?: number;
  showGuides?: boolean;
  onClose?: () => void;
};

type BooleanSettingKey = {
  [K in SettingKey]: Settings[K] extends boolean ? K : never;
}[SettingKey];

/** A switch bound to a boolean setting. */
function BooleanSetting({
  setting,
  ...cell
}: {
  setting: BooleanSettingKey;
  row: number;
  col?: number;
  span?: 1 | 2;
  title: string;
  hint?: string;
}) {
  const value = useSetting(setting);
  return (
    <ToggleSetting
      {...cell}
      value={value}
      onChange={(next) => setSetting(setting, next)}
    />
  );
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const percentOrOff = (value: number) => (value <= 0 ? "OFF" : percent(value));

const OVERLAY_MODE_HINTS: Record<OverlayPresentMode, string> = {
  native: "Sharpest text, smoothest tracking",
  panorama: "Single wide layer around you",
  projection: "Rendered in 3D with the scene",
};

function GeneralPage({ showGuides }: { showGuides: boolean }) {
  const mode = useSetting("overlayPresentMode");
  const { key, scale, eye } = useRenderResolution();
  const base = baseEyeSize();
  // Steps past the one that already reaches the largest eye size add nothing.
  const scaleSteps = base == null
    ? RENDER_SCALE_STEPS
    : RENDER_SCALE_STEPS.filter((step, i) =>
      i === 0 || scaledEyeSize(base, step) > scaledEyeSize(base, RENDER_SCALE_STEPS[i - 1]!)
    );
  const nearestScale = scaleSteps.reduce((best, step) =>
    Math.abs(step - scale) < Math.abs(best - scale) ? step : best
  );
  const threshold = useSetting("grabThreshold");
  const grabSmoothing = useSetting("grabSmoothing");
  const grabCarryMode = useSetting("grabCarryMode");
  const cursorSmoothing = useSetting("cursorSmoothing");
  const cursorSmoothingMode = useSetting("cursorSmoothingMode");
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Overlay Mode" hint={OVERLAY_MODE_HINTS[mode]} controlCols={5}>
        <Choice
          value={mode}
          onChange={(next) => setSetting("overlayPresentMode", next)}
          options={[
            { value: "native", label: "NATIVE" },
            { value: "panorama", label: "PANORAMA" },
            { value: "projection", label: "PROJECTION" },
          ]}
        />
      </SettingCell>
      <SettingCell
        row={1}
        title="Overlay Resolution"
        hint={key != null && eye != null ? `${eye} × ${eye} per eye` : "Waiting for headset"}
      >
        <StepSlider
          steps={scaleSteps}
          value={nearestScale}
          format={percent}
          onChange={(next) => {
            if (key != null) setRenderScale(next);
          }}
        />
      </SettingCell>
      <BooleanSetting
        row={2}
        span={1}
        title="Lasers"
        hint="Aiming beams on both hands"
        setting="controllerLaser"
      />
      <BooleanSetting
        row={2}
        col={1}
        span={1}
        title="Haptics"
        hint="Vibrate on hover, click, typing"
        setting="haptics"
      />
      <SettingCell row={3} title="Grab Threshold" hint="How hard to squeeze to grab">
        <Slider
          value={threshold}
          min={0.05}
          max={0.95}
          step={0.05}
          format={percent}
          onChange={(next) => setSetting("grabThreshold", next)}
        />
      </SettingCell>
      <SettingCell
        row={4}
        title="Grab Smoothing"
        hint={grabSmoothing <= 0
          ? "Off: compositor-tracked (zero lag)"
          : grabCarryMode === "relative"
          ? "Compositor-tracked (smooth in heavy scenes)"
          : "Steadies laser grabs (absolute pose)"}
        controlCols={7}
      >
        <Grid cols={7} rows={1} padding={0} gap={INNER_GAP / 2}>
          <Cell col={0} row={0} colSpan={3}>
            <Choice
              value={grabCarryMode}
              onChange={(next) => setSetting("grabCarryMode", next)}
              options={[
                { value: "absolute", label: "ABSOLUTE" },
                { value: "relative", label: "RELATIVE" },
              ]}
            />
          </Cell>
          <Cell col={3} row={0} colSpan={4}>
            <Slider
              value={grabSmoothing}
              min={0}
              max={1}
              step={0.1}
              format={percentOrOff}
              onChange={(next) => setSetting("grabSmoothing", next)}
            />
          </Cell>
        </Grid>
      </SettingCell>
      <SettingCell
        row={5}
        title="Cursor Smoothing"
        hint={cursorSmoothingMode === "one-euro"
          ? "Adaptive 1-Euro filter"
          : "Classic exponential filter"}
        controlCols={7}
      >
        <Grid cols={7} rows={1} padding={0} gap={INNER_GAP / 2}>
          <Cell col={0} row={0} colSpan={3}>
            <Choice
              value={cursorSmoothingMode}
              onChange={(next) => setSetting("cursorSmoothingMode", next)}
              options={[
                { value: "ema", label: "CLASSIC" },
                { value: "one-euro", label: "1-EURO" },
              ]}
            />
          </Cell>
          <Cell col={3} row={0} colSpan={4}>
            <Slider
              value={cursorSmoothing}
              min={0}
              max={1}
              step={0.1}
              format={percentOrOff}
              onChange={(next) => setSetting("cursorSmoothing", next)}
            />
          </Cell>
        </Grid>
      </SettingCell>
    </SettingsPage>
  );
}

/** Notification time steps, in seconds. */
const TOAST_SECONDS_STEPS = [3, 5, 8, 10, 15, 20, 30, 45, 60] as const;

function NotificationsPage({ showGuides }: { showGuides: boolean }) {
  const seconds = useSetting("toastSeconds");
  // The nearest step, so a hand-edited value still shows sensibly.
  const nearest = TOAST_SECONDS_STEPS.reduce((best, step) =>
    Math.abs(step - seconds) < Math.abs(best - seconds) ? step : best
  );
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Notification Time" hint="How long notifications stay visible">
        <StepSlider
          steps={TOAST_SECONDS_STEPS}
          value={nearest}
          format={(s) => `${s} s`}
          onChange={(next) => setSetting("toastSeconds", next)}
        />
      </SettingCell>
      <BooleanSetting
        row={1}
        title="Desktop Notifications"
        hint="Show PC notifications in VR"
        setting="desktopNotifications"
      />
      <SettingCell row={2} title="Test Notification" hint="Send a test notification" controlCols={2}>
        <Buttons
          buttons={[{
            label: "SEND",
            onClick: () =>
              pushToast({
                title: "Test notification",
                content: `Notifications stay up for ${getSetting("toastSeconds")}s.`,
              }),
          }]}
        />
      </SettingCell>
    </SettingsPage>
  );
}

function WristPage({ showGuides }: { showGuides: boolean }) {
  const hand = useSetting("wristMenuHand");
  const scale = useSetting("wristMenuScale");
  const opacity = useSetting("wristMenuOpacity");
  const hideAngle = useSetting("wristMenuHideAngle");
  const toolbarScale = useSetting("contextToolbarScale");
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Hand" hint="Which hand wears the wrist menu" controlCols={3}>
        <Choice
          value={hand}
          onChange={(next) => setSetting("wristMenuHand", next)}
          options={[
            { value: "left", label: "LEFT" },
            { value: "right", label: "RIGHT" },
          ]}
        />
      </SettingCell>
      <SettingCell row={1} title="Size" hint="Size of the wrist menu">
        <Slider
          value={scale}
          min={0.5}
          max={2}
          step={0.1}
          format={percent}
          onChange={(next) => setSetting("wristMenuScale", next)}
        />
      </SettingCell>
      <SettingCell row={2} title="Opacity" hint="How solid the wrist menu is">
        <Slider
          value={opacity}
          min={0.2}
          max={1}
          step={0.1}
          format={percent}
          onChange={(next) => setSetting("wristMenuOpacity", next)}
        />
      </SettingCell>
      <SettingCell row={3} title="Hide When Turned" hint="Hides when tilted away from you">
        <Slider
          value={hideAngle}
          min={0}
          max={90}
          step={5}
          format={(angle) => (angle <= 0 ? "OFF" : `${Math.round(angle)}°`)}
          onChange={(next) => setSetting("wristMenuHideAngle", next)}
        />
      </SettingCell>
      <SettingCell row={4} title="Window Toolbar Size" hint="Size of window control bars">
        <Slider
          value={toolbarScale}
          min={0.5}
          max={2}
          step={0.1}
          format={percent}
          onChange={(next) => setSetting("contextToolbarScale", next)}
        />
      </SettingCell>
    </SettingsPage>
  );
}

/** Rows for displays: the rest of the page holds the outline switch and adding a display. */
const MAX_DISPLAY_ROWS = 4;
/** Outputs a display row offers side by side. */
const MAX_OUTPUT_CHOICES = 4;

function DisplaysPage({ showGuides }: { showGuides: boolean }) {
  const workspace = useWorkspaceLayoutSnapshot();
  const displays = workspace.displays.slice(0, MAX_DISPLAY_ROWS);
  const outputs = workspace.outputs.map((output) => ({ value: output.id, label: output.name }));
  const unassigned = workspace.outputs.find((output) => output.assignedDisplayId == null);
  const nextRow = Math.max(1, displays.length);
  return (
    <SettingsPage showGuides={showGuides}>
      {displays.length === 0 && (
        <SettingCell
          row={0}
          title="No Displays Yet"
          hint="Appears once screen capture starts"
        />
      )}
      {displays.map((display, row) => {
        // The display's own output always shows, then as many others as fit.
        const choices = [
          ...outputs.filter((output) => output.value === display.outputId),
          ...outputs.filter((output) => output.value !== display.outputId),
        ].slice(0, MAX_OUTPUT_CHOICES);
        return (
          <SettingCell
            key={display.id}
            row={row}
            title={`Display ${display.ordinal}${display.root ? " (main)" : ""}`}
            hint="Which monitor it shows"
            controlCols={Math.min(6, 2 * choices.length)}
          >
            <Choice
              value={display.outputId}
              onChange={(next) => assignWorkspaceLayoutOutput(display.id, next)}
              options={outputs.filter((o) => choices.includes(o))}
            />
          </SettingCell>
        );
      })}
      <BooleanSetting
        row={nextRow}
        title="Window Outlines"
        hint="Show borders around grabbable windows"
        setting="grabboxOutline"
      />
      {unassigned && (
        <SettingCell
          row={nextRow + 1}
          title={`Add ${unassigned.name}`}
          hint="Show another monitor in VR"
          controlCols={2}
        >
          <Buttons
            buttons={[{ label: "ADD", onClick: () => addWorkspaceLayoutOutput(unassigned.id) }]}
          />
        </SettingCell>
      )}
    </SettingsPage>
  );
}

const LAYOUT_SLOTS = [1, 2, 3] as const;

function LayoutsPage({ showGuides }: { showGuides: boolean }) {
  const slots = useWorkspaceLayoutSnapshot().layoutSlots;
  return (
    <SettingsPage showGuides={showGuides}>
      {LAYOUT_SLOTS.map((slot) => {
        const summary = slots?.[slot - 1] ?? null;
        return (
          <SettingCell
            key={slot}
            row={slot - 1}
            title={`Layout ${slot}`}
            hint={summary
              ? `${summary.displays} display${summary.displays === 1 ? "" : "s"}`
              : "Empty"}
            controlCols={4}
          >
            <Buttons
              buttons={[
                {
                  label: "SAVE",
                  onClick: () => {
                    saveLayoutSlot(slot);
                    pushToast({ source: "Layouts", title: `Saved layout ${slot}`, tone: "info", hud: { icon: "💾" } });
                  },
                },
                {
                  label: "LOAD",
                  disabled: summary == null,
                  onClick: () => loadLayoutSlot(slot),
                },
              ]}
            />
          </SettingCell>
        );
      })}
      <BooleanSetting
        row={3}
        title="Playspace Drag"
        hint="Hold Space Drag to pull yourself around"
        setting="spaceMoveEnabled"
      />
      <SettingCell row={4} title="Reset Playspace" hint="Return to your original playspace" controlCols={2}>
        <Buttons buttons={[{ label: "RESET", tone: "danger", onClick: () => resetPlayspace() }]} />
      </SettingCell>
    </SettingsPage>
  );
}

function KeyboardPage({ showGuides }: { showGuides: boolean }) {
  const locale = useSetting("keyboardLocale") ?? "auto";
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell row={0} title="Keyboard Layout" hint="Language shown on the keys">
        <Choice
          value={locale}
          onChange={(next) => setSetting("keyboardLocale", next === "auto" ? null : next)}
          options={[
            { value: "auto", label: "AUTO" },
            { value: "us", label: "US" },
            { value: "fi", label: "FI" },
          ]}
        />
      </SettingCell>
      <BooleanSetting
        row={1}
        title="Typing Sounds"
        hint="Play a click sound when typing"
        setting="typingSounds"
      />
    </SettingsPage>
  );
}

/**
 * PATH and WIND are experimental: where they are hidden (production builds without
 * `PETPLAY_EXPERIMENTAL_TEXT=1`) the renderer falls back to MSDF, so they are not offered.
 */
const TEXT_RENDERER_OPTIONS = [
  { value: "msdf", label: "MSDF" },
  { value: "pathfinder", label: "PATH", experimental: true },
  { value: "glyph", label: "GLYPH" },
  { value: "windfoil", label: "WIND", experimental: true },
].filter((option) => !option.experimental || experimentalTextRenderersShown())
  .map(({ value, label }) => ({ value, label }));

function TextPage({ showGuides }: { showGuides: boolean }) {
  const textRenderer = useSetting("textRenderer") ?? "msdf";
  const filter = useSetting("panoramaFilter") ?? "catmull-rom";
  const aaWidth = useSetting("glyphAaWidth");
  const glyphWeight = useSetting("glyphWeightPixels");
  return (
    <SettingsPage showGuides={showGuides}>
      <SettingCell
        row={0}
        title="Text Renderer"
        hint="How text is drawn"
        controlCols={Math.min(6, TEXT_RENDERER_OPTIONS.length * 2)}
      >
        <Choice
          value={textRenderer}
          onChange={(next) =>
            setSetting("textRenderer", next as "msdf" | "pathfinder" | "glyph" | "windfoil")}
          options={TEXT_RENDERER_OPTIONS}
        />
      </SettingCell>
      <SettingCell row={1} title="Panorama Sharpness" hint="Image sharpness in Panorama mode">
        <Choice
          value={filter}
          onChange={(next) => setSetting("panoramaFilter", next as "linear" | "catmull-rom")}
          options={[
            { value: "linear", label: "SMOOTH" },
            { value: "catmull-rom", label: "SHARP" },
          ]}
        />
      </SettingCell>
      <SettingCell row={2} title="Text Sharpness" hint="Edge softness (lower is sharper)">
        <Slider
          value={aaWidth}
          min={0.5}
          max={1}
          step={0.05}
          format={(v) => v.toFixed(2)}
          onChange={(next) => setSetting("glyphAaWidth", next)}
        />
      </SettingCell>
      <SettingCell row={3} title="Text Thickness" hint="Makes text slightly thicker">
        <Slider
          value={glyphWeight}
          min={0}
          max={0.25}
          step={0.01}
          format={(v) => `${v.toFixed(2)} px`}
          onChange={(next) => setSetting("glyphWeightPixels", next)}
        />
      </SettingCell>
    </SettingsPage>
  );
}

function MultiplayerPage({ showGuides }: { showGuides: boolean }) {
  const networking = useSetting("stageforgeNetworking");
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        title="Multiplayer"
        hint="Connect to other PetPlay users"
        value={networking}
        onChange={(next) => {
          setSetting("stageforgeNetworking", next);
          try {
            PostMan.PostMessage({
              target: System,
              type: "SETNETWORKING",
              payload: { enabled: next },
            });
          } catch {
            // The standalone UI preview runs outside a Stageforge actor worker.
          }
        }}
      />
      <BooleanSetting
        row={1}
        title="Laser Names"
        hint="Show names on others' pointers"
        setting="sharedPointerNames"
      />
    </SettingsPage>
  );
}

/** Mod rows per page of the mods list, under the two rows for user mods and the folder. */
const MODS_PER_PAGE = 4;

/** User mods on or off, then the installed mods (`classes/mods/catalog.ts`), each with a switch. */
function ModsPage({ showGuides }: { showGuides: boolean }) {
  const userMods = useSetting("userMods");
  const disabled = useSetting("disabledMods");
  const states = useModStates();
  const [mods, setMods] = useState(() => listMods());
  const [page, setPage] = useState(0);
  // Turning user mods on or off changes which mods there are.
  useEffect(() => setMods(rescanMods()), [userMods]);
  const pages = Math.max(1, Math.ceil(mods.length / MODS_PER_PAGE));
  const shownPage = Math.min(page, pages - 1);
  const shown = mods.slice(shownPage * MODS_PER_PAGE, (shownPage + 1) * MODS_PER_PAGE);
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        title="Mods"
        hint={userMods ? "Built-in and custom mods are on" : "All mods off (including VRChat)"}
        value={userMods}
        onChange={(next) => setSetting("userMods", next)}
      />
      <SettingCell
        row={1}
        title="Mods Folder"
        hint={userModsDir()}
        controlCols={pages > 1 ? 6 : 2}
      >
        <Buttons
          buttons={[
            pages > 1 && {
              label: "PREVIOUS",
              disabled: shownPage === 0,
              onClick: () => setPage(shownPage - 1),
            },
            pages > 1 && {
              label: "NEXT",
              disabled: shownPage === pages - 1,
              onClick: () => setPage(shownPage + 1),
            },
            { label: "RESCAN", onClick: () => setMods(rescanMods()) },
          ]}
        />
      </SettingCell>
      {shown.map((mod, index) => {
        const where = mod.source === "builtin"
          ? "Built in"
          : mod.replacesBuiltin
          ? "Custom (overrides built-in)"
          : "Custom";
        const enabled = !disabled.includes(mod.id);
        // A bad mod.json, then why an enabled mod is not running (`classes/mods/modStates.ts`).
        const problem = mod.error ?? (enabled ? states[mod.id]?.error : null) ?? null;
        return (
          <ToggleSetting
            key={`${mod.source}:${mod.id}`}
            row={index + 2}
            title={mod.name}
            hint={problem != null
              ? `Not running: ${problem}`
              : [where, mod.description].filter(Boolean).join(" · ")}
            hintTone={problem != null ? "danger" : "dim"}
            value={enabled}
            onChange={(next) =>
              setSetting(
                "disabledMods",
                next ? disabled.filter((id) => id !== mod.id) : [...disabled, mod.id],
              )}
          />
        );
      })}
    </SettingsPage>
  );
}

const PAGES: Record<string, React.ComponentType<{ showGuides: boolean }>> = {
  general: GeneralPage,
  notifications: NotificationsPage,
  wrist: WristPage,
  displays: DisplaysPage,
  layouts: LayoutsPage,
  keyboard: KeyboardPage,
  text: TextPage,
  multiplayer: MultiplayerPage,
  mods: ModsPage,
  install: InstallPage,
};

/** The sidebar keeps this many rows, so its items keep one size until mods add more. */
const MIN_SIDEBAR_ROWS = 10;

export function SettingsWindow({
  initialCategory = "general",
  pixelSize = 1,
  showGuides = false,
  onClose,
}: SettingsWindowProps) {
  const [category, setCategory] = useState<SettingsCategoryId>(initialCategory);
  // Lazy-mount each category on first visit, then keep it mounted and toggle `display`
  // so switching back to any visited tab does zero React/uikit/MSDF teardown or rebuild.
  const [visited, setVisited] = useState<ReadonlySet<SettingsCategoryId>>(
    () => new Set([initialCategory]),
  );
  const selectCategory = useCallback((next: SettingsCategoryId) => {
    setCategory(next);
    setVisited((prev) => {
      if (prev.has(next)) return prev;
      const copy = new Set(prev);
      copy.add(next);
      return copy;
    });
  }, []);
  const contributed = settingsCategories.use();
  const categories = placeAfter(CATEGORIES, contributed);
  const activeMeta = categories.find((c) => c.id === category) ?? categories[0]!;
  // A mod's category goes away when the mod is turned off.
  const categoryShown = categories.some((c) => c.id === category);
  useEffect(() => {
    if (!categoryShown) setCategory("general");
  }, [categoryShown]);

  return (
    <Grid
      cols={SETTINGS_WINDOW_COLS}
      rows={SETTINGS_WINDOW_ROWS}
      width={SETTINGS_WINDOW_WIDTH}
      height={SETTINGS_WINDOW_HEIGHT}
      gap={GAP}
      padding={GAP}
      radius={RADIUS.shell}
      pixelSize={pixelSize}
      pointerEventsOrder={20}
      showGuides={showGuides}
    >
      <Cell col={0} row={0} colSpan={2} rowSpan={5} surface="tile">
        <Grid
          cols={1}
          rows={Math.max(MIN_SIDEBAR_ROWS, categories.length)}
          gap={INNER_GAP / 2}
          padding={INNER_GAP}
          showGuides={showGuides}
        >
          {categories.map((cat, idx) => {
            const active = cat.id === category;
            const ink = active ? COLOR.onAccent : COLOR.ink;
            return (
              <Cell
                key={cat.id}
                col={0}
                row={idx}
                surface={active ? "accent" : "none"}
                hoverGrow={false}
                flexDirection="row"
                alignItems="center"
                justifyContent="flex-start"
                paddingX={14}
                gap={12}
                onClick={active ? undefined : () => selectCategory(cat.id)}
              >
                <Icon name={cat.icon} size={22} color={ink} />
                <CellText fontSize={18} color={ink} inset={30}>{cat.label}</CellText>
              </Cell>
            );
          })}
        </Grid>
      </Cell>

      <Cell
        col={2}
        row={0}
        colSpan={5}
        flexDirection="row"
        alignItems="center"
        justifyContent="flex-start"
        paddingX={INNER_GAP + 12}
      >
        <CellText fontSize={40} inset={INNER_GAP + 12}>{activeMeta.label}</CellText>
      </Cell>
      <Cell col={7} row={0} surface="tile" onClick={onClose}>
        <Icon name="close" size={40} color={COLOR.ink} />
      </Cell>

      {/* Visited pages stay mounted; the others are hidden with display="none". */}
      <Cell col={2} row={1} colSpan={6} rowSpan={4}>
        {categories.filter((cat) => visited.has(cat.id)).map((cat) => {
          const Page = PAGES[cat.id];
          const ModPage = contributed.find((c) => c.id === cat.id)?.Page;
          return (
            <Container
              key={cat.id}
              display={category === cat.id ? "flex" : "none"}
              width="100%"
              height="100%"
            >
              {Page
                ? <Page showGuides={showGuides} />
                : ModPage
                ? <ModPage showGuides={showGuides} active={category === cat.id} />
                : null}
            </Container>
          );
        })}
      </Cell>
    </Grid>
  );
}
