/**
 * Contextual toolbar for a selected spatial node.
 *
 * Uses the same vocabulary as the wrist overlay — black card, white outlines,
 * one accent, text in pills — but not its 4x4 tile grid. The grid is the wrist
 * panel's *frame*; this is a floating contextual surface whose content varies
 * with the node in focus, so it takes the tokens and the recursive spacing and
 * radius rules without the fixed layout.
 *
 * Widths still snap to the slot grid: actions span a whole number of slots and
 * two fit per row, so the card's right edge is straight no matter how long the
 * labels are. That is the rule that keeps an otherwise rigid system from
 * reading as loose.
 */
import React, { useEffect, useRef, useState } from "react";
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { useFrame } from "@react-three/fiber/webgpu";
import type { AllowedPointerEventsType } from "@pmndrs/pointer-events";
import { Container } from "../../submodules/threewebxrwebgpudeno/webgpu-uikit.tsx";
import { measureMsdfTextNow } from "../../submodules/threewebxrwebgpudeno/msdf-text.tsx";
import { Text } from "./ui/text.tsx";
import { truncateTextSync } from "./ui/wrapText.ts";
import { Pill } from "./ui/primitives.tsx";
import { sliderFractionFromEvent } from "./ui/gridControls.tsx";
import { Icon, type IconName } from "./ui/icons.tsx";
import {
  COLOR,
  GAP,
  INNER_GAP,
  OUTLINE_WIDTH,
  RADIUS,
  slotSize,
  UNIT,
  unitSpan,
} from "./ui/tokens.ts";
import { pulseForPointerEvent } from "./haptics.ts";
import { GrabBox, type GrabBoxManipulationOptions } from "./grabbox.tsx";
import type { PointerSurfaceKind } from "./pointerSurfaces.ts";
import { useToolEditMode } from "./toolEditMode.ts";
import { getSetting, setSetting } from "../settings.ts";
import { defaultApply, type HandleState } from "@pmndrs/handle";
import { recordPress } from "./pressLog.ts";
import { getHeadObject } from "./trackedOrigins.ts";
import { composeWorldMatrix } from "./facingVisibility.tsx";

/**
 * Action id -> glyph.
 *
 * Icons rather than words, like other overlays' toolbars. It also fits this
 * system better: a single-unit element *inside a card* is a circle, so a row of
 * actions becomes a row of circles in a card sized to hold them — rule 4
 * exactly ("a 3-button menu is a 3-wide card holding 3 circles").
 *
 * An action with no mapping falls back to a generic glyph rather than
 * disappearing, so adding one to the scene never silently produces a blank
 * button.
 */
const ACTION_ICONS: Record<string, IconName> = {
  "add-display": "add",
  // `link`, not `link_off`: the button reports that the node *is* linked. The
  // icon names the state, the accent says it is on, and pressing it ends it.
  detach: "link",
  delete: "delete",
  lock: "lock",
  reset: "refresh",
  settings: "settings",
};

const FALLBACK_ACTION_ICON: IconName = "more_horiz";

export type SpatialContextAction = {
  id: string;
  label: string;
  icon?: IconName;
  tone?: "normal" | "danger" | "accent";
  disabled?: boolean;
  run: () => void;
};

export type SpatialContextToolbarProps = {
  title: string;
  actions: SpatialContextAction[];
  /** Legacy inline settings children (wrapped in the toolbar's default settings shell). */
  settings?: React.ReactNode;
  /** Self-contained recursive-grid settings panel (e.g. `DisplaySettingsPanel`), rendered directly. */
  settingsPanel?: React.ReactNode;
  /**
   * Where the card attaches, in the node's space: the middle of the bottom edge, which the card
   * hangs below; with `side: "above"` the middle of the top edge, which it stands on; with
   * `"left"`/`"right"` that side's top corner, which it hangs beside.
   */
  position: [number, number, number];
  /**
   * "above" when something hangs from the node's bottom edge (a hinged keyboard): below, the card
   * would sit behind it and every button would lose the ray to the keys in front. "left"/"right"
   * when both edges are taken (a window between another window and a keyboard): the card turns
   * into a narrow column beside the node.
   */
  side?: "below" | "above" | "left" | "right";
  /**
   * With `side: "above"`, the node-space corner the settings card hangs from by its top-left
   * corner (a window's top-right corner). Growing up from a raised card would put the settings
   * far above eye level, and hanging them over the window would reach down behind the keyboard,
   * so they open beside it.
   */
  settingsPosition?: [number, number, number];
  /**
   * The node's place in its hierarchy, shown as a badge at the start of the title row. The card
   * covers the space the floating badge would take, so it carries the badge while it is open.
   */
  role?: HierarchyRole;
  /** World size, independent of how far the node is scaled. */
  scale?: number;
  /**
   * Whether the card shows. Keep it mounted and flip this rather than mounting it on selection:
   * uikit builds the icons a couple of frames after mount, so a fresh card popped in half-drawn.
   */
  open?: boolean;
  /** Initial state of the settings sub-panel (default false; useful in UI previews). */
  defaultSettingsOpen?: boolean;
  /** The title is a button that opens and closes a picker (what a display shows). */
  picker?: { open: boolean; onChange: (open: boolean) => void };
  /** When true, displays a wifi/signal icon next to the display name. */
  sharing?: boolean;
  pointerEventsType?: AllowedPointerEventsType;
  /** What it is to the laser (`pointerSurfaces.ts`): a keyboard's toolbar is reached like its keys. */
  pointerSurface?: PointerSurfaceKind;
};

/**
 * Icon button: a **rounded square**, not a circle.
 *
 * The circle rule is about what an element sits *on*, not how deep it is: this
 * card's background is the same pure black ground the wrist shell uses, so its
 * children are top-level elements and take the tile shape. A circle would only
 * be right one level further in, sitting on a grey tile.
 *
 * The label is the tooltip: while the tile is hovered it replaces the title in
 * the card's pill — an icon-only control still has to say what it is somewhere.
 */
function ActionTile(
  { action, onHover }: {
    action: SpatialContextAction;
    onHover: (id: string | null) => void;
  },
) {
  const [hovered, setHovered] = useState(false);
  const hover = (next: boolean) => {
    // A disabled tile still says what it is; it just doesn't light up.
    setHovered(next && !action.disabled);
    onHover(next ? action.id : null);
  };
  const danger = action.tone === "danger";
  const accent = action.tone === "accent";
  const filled = (danger || accent) && !action.disabled;
  const fill = danger
    ? (hovered ? COLOR.dangerBright : COLOR.danger)
    : accent
    ? (hovered ? COLOR.accentBright : COLOR.accent)
    : hovered
    ? COLOR.tileHi
    : COLOR.tile;
  const ink = action.disabled
    ? COLOR.inkDim
    : danger
    ? COLOR.onDanger
    : accent
    ? COLOR.onAccent
    : COLOR.ink;
  return (
    <Container
      width={UNIT}
      height={UNIT}
      // Concentric with the card: its radius minus the padding it sits inside.
      borderRadius={RADIUS.shell - GAP}
      alignItems="center"
      justifyContent="center"
      backgroundColor={filled ? fill : hovered ? COLOR.tileHi : COLOR.tile}
      backgroundOpacity={1}
      onPointerOver={(event: unknown) => {
        hover(true);
        if (!action.disabled) pulseForPointerEvent(event, "hover");
      }}
      onPointerOut={() => hover(false)}
      onClick={action.disabled ? undefined : (event: unknown) => {
        pulseForPointerEvent(event, "click");
        recordPress(`toolbar:${action.id}`, event);
        action.run();
      }}
    >
      <Icon
        name={action.icon ?? ACTION_ICONS[action.id] ?? FALLBACK_ACTION_ICON}
        size={40}
        color={ink}
      />
    </Container>
  );
}

const TITLE_ARROW = 30;

/** The title as a button: what the display shows, and the way to change it. */
function TitleButton({ text, open, height, onClick, children }: {
  text: string;
  open: boolean;
  height: number;
  onClick: () => void;
  children?: React.ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const ink = open ? COLOR.onAccent : COLOR.ink;
  return (
    <Container
      flexGrow={1}
      height={height}
      borderRadius={height / 2}
      borderWidth={open ? 0 : OUTLINE_WIDTH}
      borderColor={hovered ? COLOR.accent : COLOR.outline}
      backgroundColor={hovered ? COLOR.accentBright : COLOR.accent}
      backgroundOpacity={open ? 1 : 0}
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      paddingX={GAP}
      onPointerOver={(event: unknown) => {
        setHovered(true);
        pulseForPointerEvent(event, "hover");
      }}
      onPointerOut={() => setHovered(false)}
      onClick={(event: unknown) => {
        pulseForPointerEvent(event, "click");
        recordPress("toolbar:source", event);
        onClick();
      }}
    >
      <Container
        pointerEvents="none"
        flexDirection="row"
        alignItems="center"
        gap={INNER_GAP}
        backgroundOpacity={0}
      >
        <Text color={ink} fontSize={32}>{text}</Text>
        {children}
      </Container>
      <Icon name={open ? "arrow_upward" : "arrow_downward"} size={TITLE_ARROW} color={ink} />
    </Container>
  );
}

/** Metres between the node's edge and the near side of the card. */
const EDGE_GAP = 0.015;
/** The card's default world scale (`scale` prop). */
const DEFAULT_TOOLBAR_SCALE = 0.72;

/**
 * The card's size in its own units (uikit pixels × 0.001): shell padding, the title pill and rows
 * of tiles, with the settings closed. Two tiles wide beside a window, one row of them otherwise.
 */
function cardSize(tileCount: number, vertical: boolean): [number, number] {
  const units = vertical ? 2 : Math.max(2, tileCount);
  const rows = vertical ? Math.max(1, Math.ceil(tileCount / 2)) : 1;
  const width = unitSpan(units) + GAP * 2;
  const height = GAP * 2 + slotSize(units) + GAP + rows * UNIT + (rows - 1) * GAP;
  return [width * 0.001, height * 0.001];
}

/**
 * The menu's world footprint for choosing a side clear of other windows
 * (`displayToolbarSide`). `tileCount` counts the actions and the settings button.
 */
export function contextToolbarFootprint(
  tileCount: number,
  scale = DEFAULT_TOOLBAR_SCALE,
): { horizontal: [number, number]; vertical: [number, number]; gap: number } {
  const k = scale * getSetting("contextToolbarScale");
  const [hw, hh] = cardSize(tileCount, false);
  const [vw, vh] = cardSize(tileCount, true);
  return { horizontal: [hw * k, hh * k], vertical: [vw * k, vh * k], gap: EDGE_GAP };
}
/** The `contextToolbarScale` setting's range. */
const MIN_USER_SCALE = 0.5;
const MAX_USER_SCALE = 2;
/** Maximum angle (radians) a docked context toolbar hinges forward toward the viewer. */
export const MAX_TOOLBAR_HINGE_RAD = (50 * Math.PI) / 180;
/** Exponential smoothing rate (1/s) for auto-hinging toward the viewer's head. */
const HINGE_SMOOTH_RATE = 10;
/**
 * The drawn hinge follows the smoothed one in steps of this (radians): under 0.1 mm at the card's
 * far edge, a fraction of a headset pixel. A head is never still, and an angle that follows its last
 * micrometre sends the whole scene to the renderer every frame.
 */
const HINGE_STEP = 0.0003;

/**
 * Compute the forward hinge angle (radians) about the docked edge so a context toolbar + settings
 * card faces the viewer's head for readability.
 *
 * `headLocal` is the viewer's head position in metres relative to the hinge edge, expressed in the
 * parent display's unrotated local axes (`+X` right, `+Y` up, `+Z` toward viewer).
 *
 * - `"above"` / `"below"` rotate around `+X` (`above` in `[0, max]`, `below` in `[-max, 0]`).
 * - `"left"` / `"right"` rotate around `+Y` (`left` in `[0, max]`, `right` in `[-max, 0]`).
 */
export function computeToolbarHingeAngle(
  side: "above" | "below" | "left" | "right",
  headLocal: { x: number; y: number; z: number },
  centerOffsetMeters: number,
  maxAngleRad = MAX_TOOLBAR_HINGE_RAD,
): number {
  if (headLocal.z <= 0.05) return 0;
  if (side === "above") {
    const dy = headLocal.y - centerOffsetMeters;
    return Math.max(0, Math.min(maxAngleRad, Math.atan2(-dy, headLocal.z)));
  }
  if (side === "below") {
    const dy = headLocal.y + centerOffsetMeters;
    return Math.min(0, Math.max(-maxAngleRad, Math.atan2(-dy, headLocal.z)));
  }
  if (side === "left") {
    const dx = headLocal.x + centerOffsetMeters;
    return Math.max(0, Math.min(maxAngleRad, Math.atan2(dx, headLocal.z)));
  }
  const dx = headLocal.x - centerOffsetMeters;
  return Math.min(0, Math.max(-maxAngleRad, Math.atan2(dx, headLocal.z)));
}

export function SpatialContextToolbar({
  title,
  actions,
  settings,
  settingsPanel,
  position,
  side = "below",
  settingsPosition,
  role,
  scale = DEFAULT_TOOLBAR_SCALE,
  pointerEventsType = "all",
  pointerSurface = "window",
  open = true,
  defaultSettingsOpen = false,
  sharing = false,
  picker,
}: SpatialContextToolbarProps) {
  const [settingsOpen, setSettingsOpen] = useState(defaultSettingsOpen);
  // Lazy-mount the settings panel on first gear click, then keep mounted and toggle visibility
  // so reopening Display Settings doesn't stall ~30 ms rebuilding uikit cells & MSDF text.
  const [hasOpenedSettings, setHasOpenedSettings] = useState(defaultSettingsOpen);
  useEffect(() => {
    if (settingsOpen && !hasOpenedSettings) setHasOpenedSettings(true);
  }, [settingsOpen, hasOpenedSettings]);
  const hasSettings = settingsPanel != null || settings != null;
  // Once the user opens a panel's settings or its picker, keep the toolbar pinned open even if
  // focus moves elsewhere; it only closes when that is toggled off.
  const effectiveOpen = open || settingsOpen || picker?.open === true;
  // By id, so the tooltip follows a label that changes on click (Lock -> "Locked — unlock") and
  // goes away with a tile that a click removed, which never gets its pointer-out.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  useEffect(() => {
    if (effectiveOpen) return;
    setHoveredId(null);
  }, [effectiveOpen]);

  // Rule 4: the card is sized in whole element units to what it holds — a
  // 3-button menu is a 3-wide card holding 3 buttons. Two is the floor, or the
  // title pill has no room to say anything useful.
  const tileCount = actions.length + (hasSettings ? 1 : 0);
  const units = Math.max(2, tileCount);
  // Beside the node the card is a column two tiles wide, the narrowest the title pill reads at;
  // the tiles wrap into rows of two.
  const vertical = side === "left" || side === "right";
  const cardUnits = vertical ? 2 : units;
  const settingsAction: SpatialContextAction = {
    id: "settings",
    label: settingsOpen ? "Hide settings" : "Settings",
    tone: settingsOpen ? "accent" : "normal",
    run: () => {
      setSettingsOpen((open) => !open);
      picker?.onChange(false);
    },
  };
  const hoverLabel = hoveredId == null
    ? null
    : [...actions, ...(hasSettings ? [settingsAction] : [])]
      .find((action) => action.id === hoveredId)?.label ?? null;
  const rawHeading = hoverLabel ?? title;
  const headingMaxWidth = unitSpan(cardUnits) -
    (role != null ? slotSize(cardUnits) + INNER_GAP : 0) -
    (picker ? GAP * 2 + INNER_GAP + TITLE_ARROW : INNER_GAP * 2) -
    (sharing && hoverLabel == null ? 26 + INNER_GAP : 0);
  const headingText = React.useMemo(() => {
    if (measureMsdfTextNow(rawHeading, 32) == null) return rawHeading;
    return truncateTextSync(
      rawHeading,
      headingMaxWidth,
      (line) => measureMsdfTextNow(line, 32)?.width ?? 0,
    );
  }, [headingMaxWidth, rawHeading]);

  // The card is a control, not part of the window: it stays the same size and the same distance
  // below the edge however far the window is scaled, so counter the parent's world scale each
  // frame. It appears at full size: a scale-in pop read as motion and was nauseating in VR.
  const group = useRef<THREE.Group>(null);
  const settingsGroup = useRef<THREE.Group>(null);
  const scratch = useRef({
    parentScale: new THREE.Vector3(),
    parentWorldMatrix: new THREE.Matrix4(),
    parentWorldPos: new THREE.Vector3(),
    parentWorldQuat: new THREE.Quaternion(),
    parentWorldQuatInv: new THREE.Quaternion(),
    hingeWorldPos: new THREE.Vector3(),
    headWorldMatrix: new THREE.Matrix4(),
    headWorldPos: new THREE.Vector3(),
    headLocal: new THREE.Vector3(),
  });
  const hingeAngleRef = useRef(0);
  const wasOpenRef = useRef(false);
  // Edit layout mode resizes the card (never moves it): the trigger resize or a two-hand pinch
  // scales this inner group, and letting go folds that into the shared `contextToolbarScale`.
  const editing = useToolEditMode();
  const resizeRef = useRef<THREE.Group>(null);
  const resizeFolded = useRef(false);
  const resizeOptions = React.useMemo((): GrabBoxManipulationOptions => ({
    // Resize only: one hand by trigger, two hands by pinch, about the docked edge.
    translate: false,
    rotate: false,
    scale: { uniform: true },
    multitouch: true,
    triggerResize: {},
    apply: (state: HandleState<unknown>, target: import("three").Object3D) => {
      defaultApply(state, target);
      if (!state.last) return;
      const k = target.scale.x;
      if (Math.abs(k - 1) < 1e-4) return;
      const current = getSetting("contextToolbarScale");
      setSetting(
        "contextToolbarScale",
        Math.min(MAX_USER_SCALE, Math.max(MIN_USER_SCALE, current * k)),
      );
      resizeFolded.current = true;
    },
  }), []);
  useFrame((frameState, delta) => {
    const node = group.current;
    if (node?.parent == null) return;
    const s = scratch.current;
    node.parent.getWorldScale(s.parentScale);
    const k = scale * getSetting("contextToolbarScale");
    // The setting now carries the resize: drop it from the inner group in the same frame.
    if (resizeFolded.current) {
      resizeFolded.current = false;
      resizeRef.current?.scale.setScalar(1);
    }
    node.scale.set(k / s.parentScale.x, k / s.parentScale.y, k / s.parentScale.z);
    if (vertical) {
      const gap = (side === "right" ? EDGE_GAP : -EDGE_GAP) / s.parentScale.x;
      node.position.set(position[0] + gap, position[1], position[2]);
    } else {
      const gap = (side === "above" ? EDGE_GAP : -EDGE_GAP) / s.parentScale.y;
      node.position.set(position[0], position[1] + gap, position[2]);
      // Inside the counter-scaled group, a node-space offset d is d * parentScale / k.
      const card = settingsGroup.current;
      if (card != null && settingsPosition != null) {
        card.position.set(
          (settingsPosition[0] - position[0]) * s.parentScale.x / k + EDGE_GAP / k,
          (settingsPosition[1] - position[1] - gap) * s.parentScale.y / k,
          (settingsPosition[2] - position[2]) * s.parentScale.z / k,
        );
      }
    }

    if (!effectiveOpen) {
      wasOpenRef.current = false;
      return;
    }

    // Hinge the docked menu gently forward toward the viewer's head so elevated/low/side menus
    // stay square-on and easy to read.
    const head = getHeadObject(frameState.gl, frameState.camera as unknown as THREE.Camera);
    if (head != null) {
      composeWorldMatrix(node.parent, s.parentWorldMatrix);
      s.parentWorldMatrix.decompose(s.parentWorldPos, s.parentWorldQuat, s.parentScale);
      s.hingeWorldPos.copy(node.position).applyMatrix4(s.parentWorldMatrix);
      composeWorldMatrix(head, s.headWorldMatrix);
      s.headWorldPos.setFromMatrixPosition(s.headWorldMatrix);
      s.parentWorldQuatInv.copy(s.parentWorldQuat).invert();
      s.headLocal.copy(s.headWorldPos).sub(s.hingeWorldPos).applyQuaternion(s.parentWorldQuatInv);

      const baseSpan = vertical ? cardWidth : cardHeight;
      const centerOffset = (settingsOpen && detachedSettings
        ? baseSpan + 0.264
        : baseSpan * 0.5) * k;
      const targetAngle = computeToolbarHingeAngle(side, s.headLocal, centerOffset);
      if (!wasOpenRef.current) {
        hingeAngleRef.current = targetAngle;
        wasOpenRef.current = true;
      } else {
        const dt = Math.min(0.1, Math.max(0, delta));
        const alpha = 1 - Math.exp(-HINGE_SMOOTH_RATE * dt);
        hingeAngleRef.current += (targetAngle - hingeAngleRef.current) * alpha;
      }
      const drawn = vertical ? node.rotation.y : node.rotation.x;
      const offAxis = vertical ? node.rotation.x : node.rotation.y;
      if (offAxis !== 0 || Math.abs(hingeAngleRef.current - drawn) >= HINGE_STEP) {
        if (vertical) node.rotation.set(0, hingeAngleRef.current, 0);
        else node.rotation.set(hingeAngleRef.current, 0, 0);
      }
    }
  });
  // Self-contained `settingsPanel` (e.g. `DisplaySettingsPanel`) always pops up right at the
  // hover menu, attached to the menu's outer edge so it never gets clipped by a narrower toolbar
  // shell or teleported to a distant display corner. Legacy `settings` stays inline unless the
  // toolbar is vertical or explicitly positioned.
  const detachedSettings = settingsPanel != null || vertical ||
    (side === "above" && settingsPosition != null);
  const shellFor = (n: number) => ({
    pixelSize: 0.001,
    width: unitSpan(n) + GAP * 2,
    padding: GAP,
    gap: GAP,
    alignItems: "stretch",
    borderRadius: RADIUS.shell,
    backgroundColor: COLOR.ground,
    backgroundOpacity: 1,
    pointerEventsType,
  } as const);
  // The settings panel is a fixed 4-unit card (528px, same width as the wrist shell) so sliders,
  // toggles, and 20px labels fill the card edge-to-edge cleanly.
  const settingsShell = shellFor(4);
  const toolbarShell = shellFor(cardUnits);
  // uikit pixels are 0.001 group units (`pixelSize`).
  const besideCard = (toolbarShell.width + GAP) * 0.001;
  // The card's outline for edit mode's grab box: shell padding, title pill, rows of tiles.
  const [cardWidth, cardHeight] = cardSize(tileCount, vertical);
  const cardCenter: [number, number, number] = [
    side === "right" ? cardWidth / 2 : side === "left" ? -cardWidth / 2 : 0,
    side === "above" ? cardHeight / 2 : -cardHeight / 2,
    0,
  ];

  return (
    <group
      ref={group}
      position={position}
      scale={[scale, scale, scale]}
      visible={effectiveOpen}
      userData={{ spatialContextToolbar: true, pointerSurface }}
      {
        // Pointer events ignore `visible`, so a closed card must also stop rays from reaching it.
        ...({ intersectChildren: effectiveOpen } as Record<string, unknown>)
      }
    >
      {
        /*
        A small shell rather than a tile: black ground, the shell's radius, and
        the shell's padding-equals-gap rhythm. Everything inside is therefore a
        top-level element on the same terms as the wrist panel's tiles.
      */
      }
      {
        /*
        Anchored on the window's side, so opening settings grows the card away from the window.
        Above the window it mirrors: the title stays next to the edge.
      */
      }
      {
        /*
        Beside the window it hangs from the top corner and grows down, alongside the window
        rather than into the stack above or below it.
      */
      }
      <group ref={resizeRef}>
        {editing && effectiveOpen && (
          <group position={cardCenter}>
            <GrabBox
              width={cardWidth}
              height={cardHeight}
              depth={0.02}
              // Grab only: trigger presses go through to the buttons.
              shellRayPickable={false}
              manipulationTargetRef={resizeRef}
              manipulationOptions={resizeOptions}
              grabFilter={(event) => event.pointerType !== "ray" && event.pointerType !== "poker"}
              userData={{ contextToolbarResize: true }}
            />
          </group>
        )}
        <Container
          {...toolbarShell}
          anchorX={side === "right" ? "left" : side === "left" ? "right" : undefined}
          anchorY={side === "above" ? "bottom" : "top"}
          flexDirection={side === "above" ? "column-reverse" : "column"}
        >
          {
            /*
          The one piece of text left: the icons say what the actions do, but
          nothing else says which node they act on. Spans the full card width,
          so its edges land on the grid like every other pill.

          Not accented: a node's name is not a state. Accent is reserved for
          "this is on", which for a display's name means its picker is open.
        */
          }
          <Container flexDirection="row" alignItems="center" gap={INNER_GAP}>
            {role != null && <HierarchyBadge role={role} size={slotSize(cardUnits)} />}
            {picker != null
              ? (
                <TitleButton
                  text={headingText}
                  open={picker.open}
                  height={slotSize(cardUnits)}
                  onClick={() => {
                    setSettingsOpen(false);
                    picker.onChange(!picker.open);
                  }}
                >
                  {sharing && hoverLabel == null && (
                    <Icon
                      name="wifi"
                      size={26}
                      color={picker.open ? COLOR.onAccent : COLOR.accent}
                    />
                  )}
                </TitleButton>
              )
              : (
                <Container
                  flexGrow={1}
                  height={slotSize(cardUnits)}
                  flexDirection="row"
                  alignItems="center"
                  justifyContent="flex-start"
                  gap={INNER_GAP}
                  paddingX={INNER_GAP}
                  backgroundOpacity={0}
                >
                  <Text color={COLOR.ink} fontSize={32}>
                    {headingText}
                  </Text>
                  {sharing && hoverLabel == null && (
                    <Icon name="wifi" size={26} color={COLOR.accent} />
                  )}
                </Container>
              )}
          </Container>

          <Container flexDirection="row" flexWrap="wrap" gap={GAP}>
            {actions.map((action) => (
              <ActionTile key={action.id} action={action} onHover={setHoveredId} />
            ))}
            {hasSettings && <ActionTile action={settingsAction} onHover={setHoveredId} />}
          </Container>
          {hasOpenedSettings && !detachedSettings && (
            <Container
              display={settingsOpen ? "flex" : "none"}
              backgroundOpacity={0}
              flexDirection="column"
            >
              {settingsPanel ?? settings}
            </Container>
          )}
        </Container>
        {hasOpenedSettings && detachedSettings && (
          <group
            ref={vertical || settingsPosition == null ? undefined : settingsGroup}
            visible={settingsOpen}
            {...({ intersectChildren: settingsOpen } as Record<string, unknown>)}
            position={vertical
              ? [side === "right" ? besideCard : -besideCard, 0, 0]
              : settingsPosition == null
              ? [
                0,
                side === "above" ? cardHeight + GAP * 0.001 : -(cardHeight + GAP * 0.001),
                0,
              ]
              : undefined}
          >
            {settingsPanel != null
              ? (
                <Container
                  pixelSize={0.001}
                  anchorX={side === "left" ? "right" : side === "right" ? "left" : "center"}
                  anchorY={side === "above" && settingsPosition == null ? "bottom" : "top"}
                  backgroundOpacity={0}
                >
                  {settingsPanel}
                </Container>
              )
              : (
                <Container
                  {...settingsShell}
                  anchorX={side === "left" ? "right" : side === "right" ? "left" : "center"}
                  anchorY={side === "above" && settingsPosition == null ? "bottom" : "top"}
                  flexDirection="column"
                >
                  {settings}
                </Container>
              )}
          </group>
        )}
      </group>
    </group>
  );
}

export function SpatialSettingsSection({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Container flexDirection="column" gap={INNER_GAP} paddingTop={INNER_GAP}>
      <Text color={COLOR.inkDim} fontSize={20}>{label}</Text>
      <Container flexDirection="row" flexWrap="wrap" gap={INNER_GAP}>
        {children}
      </Container>
    </Container>
  );
}

export function SpatialSettingsButton({
  label,
  selected = false,
  tone,
  onClick,
}: {
  label: string;
  selected?: boolean;
  tone?: "normal" | "danger";
  onClick: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const isDanger = tone === "danger";
  const bg = isDanger
    ? (hovered ? COLOR.dangerBright : COLOR.danger)
    : selected
    ? (hovered ? COLOR.accentBright : COLOR.accent)
    : (hovered ? COLOR.tileHi : COLOR.tile);
  const ink = isDanger
    ? COLOR.onDanger
    : selected
    ? COLOR.onAccent
    : COLOR.ink;
  return (
    <Container
      paddingX={20}
      height={58}
      borderRadius={RADIUS.slot}
      alignItems="center"
      justifyContent="center"
      backgroundColor={bg}
      backgroundOpacity={1}
      onPointerOver={(event: unknown) => {
        setHovered(true);
        pulseForPointerEvent(event, "hover");
      }}
      onPointerOut={() => setHovered(false)}
      onClick={(event: unknown) => {
        pulseForPointerEvent(event, "click");
        onClick();
      }}
    >
      <Text color={ink} fontSize={20}>{label}</Text>
    </Container>
  );
}

/** Full-width interactive toggle row for boolean display settings. */
export function SpatialSettingsToggle({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Container
      width={unitSpan(4)}
      height={62}
      paddingX={GAP}
      borderRadius={RADIUS.slot}
      backgroundColor={hovered ? COLOR.tileHi : COLOR.tile}
      backgroundOpacity={1}
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      onPointerOver={(event: unknown) => {
        setHovered(true);
        pulseForPointerEvent(event, "hover");
      }}
      onPointerOut={() => setHovered(false)}
      onClick={(event: unknown) => {
        pulseForPointerEvent(event, "click");
        onChange(!value);
      }}
    >
      <Text color={COLOR.ink} fontSize={20}>{label}</Text>
      <Container
        width={80}
        height={40}
        borderRadius={20}
        alignItems="center"
        justifyContent="center"
        backgroundColor={value ? COLOR.accent : COLOR.ground}
        backgroundOpacity={1}
      >
        <Text color={value ? COLOR.onAccent : COLOR.inkDim} fontSize={18}>
          {value ? "ON" : "OFF"}
        </Text>
      </Container>
    </Container>
  );
}

/**
 * Full-width interactive slider bar (click or drag anywhere along the track).
 * Uses the same horizontal progress-fill visual language as the battery bars.
 */
export function SpatialSettingsSlider({
  label,
  value,
  min,
  max,
  step = 0.05,
  formatValue,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  formatValue: (value: number) => string;
  onChange: (next: number) => void;
}) {
  const trackRef = useRef<THREE.Object3D | null>(null);
  const draggingPointerId = useRef<number | null>(null);
  const [hovered, setHovered] = useState(false);
  const trackWidth = unitSpan(4);
  const trackHeight = 66;
  const r = RADIUS.slot;

  const fraction = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  const fillW = Math.round(trackWidth * fraction);
  const leftR = Math.min(r, trackHeight / 2, fillW / 2);
  const rightRem = trackWidth - fillW;
  const rightR = rightRem < r ? Math.min(r - rightRem, trackHeight / 2, fillW / 2) : 0;

  const updateFromEvent = (event: unknown, hapticOnStep: boolean) => {
    const t = sliderFractionFromEvent(event, trackRef.current);
    if (t == null) return;
    const raw = min + t * (max - min);
    const snapped = Math.round(raw / step) * step;
    const clamped = Math.max(min, Math.min(max, Math.round(snapped * 1000) / 1000));
    if (Math.abs(clamped - value) > 1e-4) {
      if (hapticOnStep) pulseForPointerEvent(event, "hover");
      onChange(clamped);
    }
    (event as { stopPropagation?: () => void } | null)?.stopPropagation?.();
  };

  const endDrag = (event: unknown) => {
    const e = event as {
      pointerId?: number;
      currentTarget?: { releasePointerCapture?: (id: number) => void };
      target?: { releasePointerCapture?: (id: number) => void };
    } | null;
    if (
      draggingPointerId.current != null &&
      typeof e?.pointerId === "number" &&
      e.pointerId !== draggingPointerId.current
    ) {
      return;
    }
    const id = draggingPointerId.current;
    draggingPointerId.current = null;
    if (id != null && id >= 0) (e?.currentTarget ?? e?.target)?.releasePointerCapture?.(id);
  };

  return (
    <Container
      ref={trackRef}
      width={trackWidth}
      height={trackHeight}
      borderRadius={r}
      backgroundColor={hovered ? "#1c1e26" : "#141418"}
      backgroundOpacity={1}
      positionType="relative"
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      paddingX={GAP}
      onPointerOver={() => setHovered(true)}
      onPointerOut={() => setHovered(false)}
      onPointerDown={(event: unknown) => {
        const e = event as {
          pointerId?: number;
          pointerType?: string;
          button?: number;
          currentTarget?: { setPointerCapture?: (id: number) => void };
          target?: { setPointerCapture?: (id: number) => void };
        };
        if (e.pointerType === "grab") return;
        if (typeof e.button === "number" && e.button !== 0) return;
        const id = typeof e.pointerId === "number" ? e.pointerId : -1;
        draggingPointerId.current = id;
        if (id >= 0) (e.currentTarget ?? e.target)?.setPointerCapture?.(id);
        pulseForPointerEvent(event, "click");
        updateFromEvent(event, false);
      }}
      onPointerMove={(event: unknown) => {
        if (draggingPointerId.current == null) return;
        const e = event as {
          pointerId?: number;
          buttons?: number;
          pointerType?: string;
        };
        if (typeof e.pointerId === "number" && e.pointerId !== draggingPointerId.current) return;
        if (
          (e.pointerType === "mouse" || e.pointerType === "screen-mouse") &&
          typeof e.buttons === "number" && e.buttons === 0
        ) {
          draggingPointerId.current = null;
          return;
        }
        updateFromEvent(event, true);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={(event: unknown) => {
        const e = event as {
          pointerId?: number;
          currentTarget?: { hasPointerCapture?: (id: number) => boolean };
          target?: { hasPointerCapture?: (id: number) => boolean };
        };
        const id = draggingPointerId.current;
        if (id == null) return;
        if (typeof e.pointerId === "number" && e.pointerId !== id) return;
        if (id < 0 || !(e.currentTarget ?? e.target)?.hasPointerCapture?.(id)) {
          draggingPointerId.current = null;
        }
      }}
    >
      {fillW > 0 && (
        <Container
          pointerEvents="none"
          positionType="absolute"
          positionLeft={0}
          positionTop={0}
          width={fillW}
          height={trackHeight}
          borderTopLeftRadius={leftR}
          borderBottomLeftRadius={leftR}
          borderTopRightRadius={rightR}
          borderBottomRightRadius={rightR}
          backgroundColor="#4a4d5c"
          backgroundOpacity={1}
        />
      )}
      <Container pointerEvents="none">
        <Text color={COLOR.ink} fontSize={20}>{label}</Text>
      </Container>
      <Container pointerEvents="none">
        <Text color={COLOR.accent} fontSize={22}>{formatValue(value)}</Text>
      </Container>
    </Container>
  );
}

/**
 * Marks a node's place in the hierarchy.
 *
 * A rounded square, not a circle: it sits on the world rather than inside a
 * card, which makes it a top-level element. The circle shape belongs to
 * single-unit elements nested on a tile.
 */
type HierarchyRole = "parent" | "child" | "solo";

/** P, C or S in a circle: whether a window holds others, hangs from one, or stands alone. */
function HierarchyBadge(
  { role, size, pixelSize }: { role: HierarchyRole; size: number; pixelSize?: number },
) {
  const label = role === "parent" ? "P" : role === "child" ? "C" : "S";
  return (
    <Container
      pixelSize={pixelSize}
      width={size}
      height={size}
      flexShrink={0}
      alignItems="center"
      justifyContent="center"
      borderRadius={RADIUS.shell - GAP}
      borderWidth={OUTLINE_WIDTH}
      borderColor={COLOR.outline}
      backgroundColor={COLOR.ground}
      backgroundOpacity={1}
    >
      {
        /*
        Text directly, not wrapped in a pill: the circle already *is* the
        round container the text rule asks for (radius = half the smaller
        side), so nesting a pill inside it would be the same shape twice.
      */
      }
      <Text color={COLOR.ink} fontSize={18}>{label}</Text>
    </Container>
  );
}

export function SpatialHierarchyIndicator({
  role,
  position,
  visible = true,
}: {
  role: HierarchyRole;
  position: [number, number, number];
  visible?: boolean;
}) {
  return (
    <group
      position={position}
      visible={visible}
      userData={{ spatialHierarchyIndicator: role }}
      {...({ pointerEvents: "none" } as Record<string, unknown>)}
    >
      <HierarchyBadge role={role} size={UNIT * 0.5} pixelSize={0.001} />
    </group>
  );
}
