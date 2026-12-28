/**
 * The Settings window, on PetPlay's recursive `<Grid>` / `<Cell>` system (`grid.tsx`).
 *
 * Opens as its own window (8 × 5 grid units, 1040 × 656 px) from the wrist menu's Settings
 * button. Root grid:
 *   - cols 0..1, rows 0..4: search, PetPlay | Mods, and the pages of the chosen side
 *   - cols 2..6, row 0: the page's name, and tabs when its mod has several pages
 *   - col 7, row 0: close
 *   - cols 2..7, rows 1..4: the page, a fixed 2 × 6 grid of settings (`settingsControls.tsx`)
 *
 * A page is built from `SettingCell` and the controls next to it, so every page has the same
 * row height, type sizes, radii and colours. Mods add pages with the same parts
 * (`classes/mods/contributions.ts`). While searching, the results take the page's place.
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Container } from "../../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { Cell, Grid } from "./grid.tsx";
import { COLOR, GAP, INNER_GAP, RADIUS, unitSpan } from "./tokens.ts";
import {
  Buttons,
  CellText,
  Choice,
  SettingCell,
  SETTINGS_PAGE_ROWS,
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
import { settingsCategories, type SettingsCategoryContribution } from "../../mods/contributions.ts";
import { placeAfter } from "../../mods/registry.ts";
import { listMods, rescanMods, userModsDir } from "../../mods/catalog.ts";
import { useModStates } from "../../mods/modStates.ts";
import { PostMan, System } from "../../../submodules/stageforge/mod.ts";
import { pushToast } from "../toastStore.ts";
import { applyTextKey } from "../keyboard/textKeys.ts";
import { useSettingsWindowOpen } from "../settingsWindowStore.ts";
import {
  searchSettings,
  type SettingHit,
  settingsIndex,
  SettingsPageContext,
} from "./settingsSearch.ts";
import { beginTextInput } from "./textInput.ts";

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
  { id: "install", label: "Install", icon: "save" },
];

/** First on the Mods side of the sidebar: every installed mod, with its switch. */
const ALL_MODS = { id: "mods", label: "All Mods", icon: "grid_view" } as const;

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
      <SettingCell
        row={2}
        title="Test Notification"
        hint="Send a test notification"
        controlCols={2}
      >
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
                    pushToast({
                      source: "Layouts",
                      title: `Saved layout ${slot}`,
                      tone: "info",
                      hud: { icon: "💾" },
                    });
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
      <SettingCell
        row={4}
        title="Reset Playspace"
        hint="Return to your original playspace"
        controlCols={2}
      >
        <Buttons buttons={[{ label: "RESET", tone: "danger", onClick: () => resetPlayspace() }]} />
      </SettingCell>
      <BooleanSetting
        row={5}
        title="Recenter on Show"
        hint="Every time, not just the first"
        setting="recenterOnShow"
      />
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

/** Rows for mods, under the row for the master switch and the folder. */
const MOD_ROWS = 5;

/**
 * The master switch and the mods folder, then the installed mods (`classes/mods/catalog.ts`) two to
 * a row, each with a switch. One that cannot run has a row to itself, with room for the reason.
 */
function ModsPage({ showGuides, active }: { showGuides: boolean; active: boolean }) {
  const userMods = useSetting("userMods");
  const disabled = useSetting("disabledMods");
  const states = useModStates();
  const [mods, setMods] = useState(() => listMods());
  const [page, setPage] = useState(0);
  // Turning user mods on or off changes which mods there are, and folders come and go.
  useEffect(() => {
    if (active) setMods(rescanMods());
  }, [userMods, active]);

  const rows: { mod: typeof mods[number]; problem: string | null; col: number }[][] = [];
  for (const mod of mods) {
    // A bad mod.json, then why an enabled mod is not running (`classes/mods/modStates.ts`).
    const problem = mod.error ??
      (disabled.includes(mod.id) ? null : states[mod.id]?.error ?? null);
    const last = rows.at(-1);
    if (problem == null && last?.length === 1 && last[0]!.problem == null) {
      last.push({ mod, problem, col: 1 });
    } else {
      rows.push([{ mod, problem, col: 0 }]);
    }
  }
  const paged = rows.length > MOD_ROWS;
  const perPage = paged ? MOD_ROWS - 1 : MOD_ROWS;
  const pages = Math.max(1, Math.ceil(rows.length / perPage));
  const shownPage = Math.min(page, pages - 1);
  return (
    <SettingsPage showGuides={showGuides}>
      <ToggleSetting
        row={0}
        span={1}
        title="Mods"
        hint={userMods ? "Built-in and custom" : "All off, VRChat too"}
        value={userMods}
        onChange={(next) => setSetting("userMods", next)}
      />
      <SettingCell
        row={0}
        col={1}
        span={1}
        title="Mods Folder"
        hint={userModsDir()}
        controlCols={2}
      >
        <Buttons buttons={[{ label: "RESCAN", onClick: () => setMods(rescanMods()) }]} />
      </SettingCell>
      {rows.slice(shownPage * perPage, (shownPage + 1) * perPage).flatMap((row, index) =>
        row.map(({ mod, problem, col }) => (
          <ToggleSetting
            key={`${mod.source}:${mod.id}`}
            row={index + 1}
            col={col}
            span={problem != null ? 2 : 1}
            title={mod.name}
            hint={problem != null ? `Not running: ${problem}` : [
              mod.replacesBuiltin ? "Custom, replaces built-in" : mod.source === "user" && "Custom",
              mod.description,
            ].filter(Boolean).join(" · ")}
            hintTone={problem != null ? "danger" : "dim"}
            value={!disabled.includes(mod.id)}
            onChange={(next) =>
              setSetting(
                "disabledMods",
                next ? disabled.filter((id) => id !== mod.id) : [...disabled, mod.id],
              )}
          />
        ))
      )}
      {paged && (
        <SettingCell
          row={SETTINGS_PAGE_ROWS - 1}
          title="More Mods"
          hint={`Page ${shownPage + 1} of ${pages}`}
        >
          <Buttons
            buttons={[
              {
                label: "PREVIOUS",
                disabled: shownPage === 0,
                onClick: () => setPage(shownPage - 1),
              },
              {
                label: "NEXT",
                disabled: shownPage === pages - 1,
                onClick: () => setPage(shownPage + 1),
              },
            ]}
          />
        </SettingCell>
      )}
    </SettingsPage>
  );
}

const PAGES: Record<string, React.ComponentType<{ showGuides: boolean; active: boolean }>> = {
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

type SidebarEntry = { id: SettingsCategoryId; label: string; icon: IconName };

/** A mod's entry in the sidebar, with its pages. */
type ModEntry = SidebarEntry & { pages: SettingsCategoryContribution[] };

function modEntries(contributed: readonly SettingsCategoryContribution[]): ModEntry[] {
  const byMod = new Map<string, SettingsCategoryContribution[]>();
  for (const page of contributed) {
    const mod = page.mod ?? page.id;
    byMod.set(mod, [...byMod.get(mod) ?? [], page]);
  }
  return [...byMod].map(([mod, unordered]) => {
    const pages = placeAfter<SettingsCategoryContribution>([], unordered);
    const first = pages[0]!;
    const label = listMods().find((info) => info.id === mod)?.name ?? first.label;
    return { id: first.id, label, icon: first.icon, pages };
  }).sort((a, b) => a.label.localeCompare(b.label));
}

/** The sidebar keeps this many rows, so its items keep one size until mods add more. */
const MIN_SIDEBAR_ROWS = 11;
/** The search field and the PetPlay | Mods switch. */
const SIDEBAR_TOP_ROWS = 2;

function SidebarItem({ row, entry, active, onClick }: {
  row: number;
  entry: SidebarEntry;
  active: boolean;
  onClick: () => void;
}) {
  const ink = active ? COLOR.onAccent : COLOR.ink;
  return (
    <Cell
      col={0}
      row={row}
      surface={active ? "accent" : "none"}
      hoverGrow={false}
      flexDirection="row"
      alignItems="center"
      justifyContent="flex-start"
      paddingX={14}
      gap={12}
      onClick={active ? undefined : onClick}
    >
      <Icon name={entry.icon} size={22} color={ink} />
      <CellText fontSize={18} color={ink} inset={30}>{entry.label}</CellText>
    </Cell>
  );
}

/** Marks a part of the window for playtests (`settingsPart` in tests/playtest/lib/steps.ts). */
function Marked({ as, children }: {
  as: "settingsSidebar" | "settingsPage";
  children: React.ReactNode;
}) {
  const ref = useRef<{ userData: Record<string, unknown> } | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.userData[as] = true;
  });
  return <Container ref={ref as never} width="100%" height="100%">{children}</Container>;
}

/** Mounts one more page this often while searching, so their settings can be found. */
const INDEX_PAGE_MS = 30;

/** Text typed with the VR keyboard; null while not searching. */
function useSearch(onSubmit: () => void) {
  const [query, setQuery] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  const text = useRef("");
  const submit = useRef(onSubmit);
  submit.current = onSubmit;
  const close = useCallback(() => {
    stop.current?.();
    stop.current = null;
    text.current = "";
    setTyping(false);
    setQuery(null);
  }, []);
  const open = useCallback(() => {
    if (stop.current) return;
    setQuery(text.current);
    setTyping(true);
    stop.current = beginTextInput({
      onKey: (event) => {
        const result = applyTextKey(text.current, event);
        if ("text" in result) {
          text.current = result.text;
          setQuery(result.text);
        } else if (result.action === "submit") submit.current();
        else close();
      },
      onLost: () => {
        stop.current = null;
        setTyping(false);
      },
    });
  }, [close]);
  useEffect(() => close, [close]);
  return { query, typing, open, close };
}

function SearchResults({ query, hits, showGuides, onPick }: {
  query: string;
  hits: readonly SettingHit[];
  showGuides: boolean;
  onPick: (hit: SettingHit) => void;
}) {
  const shown = hits.slice(0, SETTINGS_PAGE_ROWS);
  return (
    <SettingsPage showGuides={showGuides}>
      {shown.map((hit, row) => (
        <SettingCell
          key={`${hit.page}:${hit.title ?? ""}`}
          row={row}
          title={hit.title ?? hit.path}
          hint={hit.title == null
            ? "Open this page"
            : [hit.path, hit.hint].filter(Boolean).join(" · ")}
          onClick={() => onPick(hit)}
        />
      ))}
      {shown.length === 0 && (
        <SettingCell
          row={0}
          title={query.trim() === "" ? "Type to Search" : "Nothing Found"}
          hint={query.trim() === ""
            ? "With the VR keyboard. Enter opens the first result"
            : "Settings of mods that are off do not show"}
        />
      )}
    </SettingsPage>
  );
}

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
  const visit = useCallback((next: SettingsCategoryId) => {
    setVisited((prev) => prev.has(next) ? prev : new Set([...prev, next]));
  }, []);

  const contributed = settingsCategories.use();
  const mods = useMemo(() => modEntries(contributed), [contributed]);
  const activeMod = mods.find((mod) => mod.pages.some((page) => page.id === category)) ?? null;
  const onModsSide = category === ALL_MODS.id || activeMod != null;
  const sidebar: readonly SidebarEntry[] = onModsSide ? [ALL_MODS, ...mods] : CATEGORIES;
  const pages = useMemo(() => [
    ...CATEGORIES.map(({ id, label }) => ({ id, path: label })),
    { id: ALL_MODS.id, path: ALL_MODS.label },
    ...mods.flatMap((mod) =>
      mod.pages.map((page) => ({
        id: page.id,
        path: mod.pages.length > 1 ? `${mod.label} / ${page.label}` : mod.label,
      }))
    ),
  ], [mods]);

  // A mod's pages go away when the mod is turned off.
  const categoryShown = pages.some((page) => page.id === category);
  useEffect(() => {
    if (!categoryShown) setCategory(ALL_MODS.id);
  }, [categoryShown]);
  useEffect(() => visit(category), [visit, category]);

  const entries = useSyncExternalStore(settingsIndex.subscribe, settingsIndex.entries);
  const search = useSearch(() => {
    if (hits[0]) pick(hits[0]);
  });
  const { query } = search;
  const searching = query != null;
  const hits = useMemo(
    () => query == null ? [] : searchSettings(query, pages, entries),
    [query, pages, entries],
  );
  const selectCategory = (next: SettingsCategoryId) => {
    search.close();
    visit(next);
    setCategory(next);
  };
  const pick = (hit: SettingHit) => {
    selectCategory(hit.page);
    if (hit.title != null) settingsIndex.pointOut(hit.page, hit.title);
  };
  // Settings are searchable once their page is mounted: do that one page at a time.
  const unvisited = searching ? pages.find((page) => !visited.has(page.id))?.id : undefined;
  useEffect(() => {
    if (unvisited == null) return;
    const timer = setTimeout(() => visit(unvisited), INDEX_PAGE_MS);
    return () => clearTimeout(timer);
  }, [unvisited, visit]);
  const windowOpen = useSettingsWindowOpen();
  useEffect(() => {
    if (!windowOpen) search.close();
  }, [windowOpen]);

  const tabs = !searching && activeMod != null && activeMod.pages.length > 1
    ? activeMod.pages
    : null;
  const title = searching
    ? "Search"
    : activeMod?.label ?? sidebar.find((entry) => entry.id === category)?.label ?? "";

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
        <Marked as="settingsSidebar">
          <Grid
            cols={1}
            rows={Math.max(MIN_SIDEBAR_ROWS, sidebar.length + SIDEBAR_TOP_ROWS)}
            gap={INNER_GAP / 2}
            padding={INNER_GAP}
            showGuides={showGuides}
          >
            <Cell col={0} row={0}>
              <Grid cols={5} rows={1} padding={0} gap={0}>
                <Cell
                  col={0}
                  row={0}
                  colSpan={searching ? 4 : 5}
                  surface="well"
                  hoverGrow={false}
                  flexDirection="row"
                  alignItems="center"
                  justifyContent="flex-start"
                  paddingX={14}
                  gap={12}
                  onClick={search.open}
                >
                  <Icon
                    name="search"
                    size={22}
                    color={search.typing ? COLOR.accent : COLOR.inkDim}
                  />
                  <CellText
                    fontSize={18}
                    color={searching ? COLOR.ink : COLOR.inkDim}
                    inset={30}
                  >
                    {searching ? `${query.slice(-14)}${search.typing ? "_" : ""}` : "Search"}
                  </CellText>
                </Cell>
                {searching && (
                  <Cell col={4} row={0} onClick={search.close}>
                    <Icon name="close" size={22} color={COLOR.ink} />
                  </Cell>
                )}
              </Grid>
            </Cell>
            <Cell col={0} row={1}>
              <Choice
                value={onModsSide ? "mods" : "petplay"}
                options={[
                  { value: "petplay", label: "PetPlay" },
                  { value: "mods", label: "Mods" },
                ]}
                onChange={(side) => selectCategory(side === "mods" ? ALL_MODS.id : "general")}
              />
            </Cell>
            {sidebar.map((entry, index) => (
              <SidebarItem
                key={entry.id}
                row={index + SIDEBAR_TOP_ROWS}
                entry={entry}
                active={!searching &&
                  (entry.id === category || (activeMod != null && activeMod.id === entry.id))}
                onClick={() => selectCategory(entry.id)}
              />
            ))}
          </Grid>
        </Marked>
      </Cell>

      <Cell
        col={2}
        row={0}
        colSpan={tabs ? 2 : 5}
        flexDirection="row"
        alignItems="center"
        justifyContent="flex-start"
        paddingX={INNER_GAP + 12}
      >
        <CellText fontSize={tabs ? 28 : 40} inset={INNER_GAP + 12}>{title}</CellText>
      </Cell>
      {tabs && (
        <Cell col={4} row={0} colSpan={3}>
          <Grid cols={1} rows={4} padding={0} gap={0}>
            <Cell col={0} row={1} rowSpan={2}>
              <Choice
                value={category}
                options={tabs.map((page) => ({ value: page.id, label: page.label }))}
                onChange={selectCategory}
              />
            </Cell>
          </Grid>
        </Cell>
      )}
      <Cell col={7} row={0} surface="tile" onClick={onClose}>
        <Icon name="close" size={40} color={COLOR.ink} />
      </Cell>

      {/* Visited pages stay mounted; the others are hidden with display="none". */}
      <Cell col={2} row={1} colSpan={6} rowSpan={4}>
        <Marked as="settingsPage">
          {pages.filter((page) => visited.has(page.id)).map(({ id }) => {
            const fromMod = contributed.find((page) => page.id === id);
            const Page = PAGES[id] ?? fromMod?.Page;
            const active = !searching && category === id;
            return (
              <Container key={id} display={active ? "flex" : "none"} width="100%" height="100%">
                <SettingsPageContext.Provider value={id}>
                  {Page && <Page key={fromMod?.hotVersion ?? 0} showGuides={showGuides} active={active} />}
                </SettingsPageContext.Provider>
              </Container>
            );
          })}
          {searching && (
            <SearchResults query={query} hits={hits} showGuides={showGuides} onPick={pick} />
          )}
        </Marked>
      </Cell>
    </Grid>
  );
}
