/** Shared helpers for playtest scripts: synthetic hands and the top-level display. */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { aimAt, type HandState } from "../../../utils/overlay-perf-harness.ts";
import { type PlaytestContext, type PlaytestStep, WRIST_MAIN } from "../../../utils/playtest.ts";
import { setSettingsWindowOpen } from "../../../classes/environment/settingsWindowStore.ts";
import { getWindowLayerVisible } from "../../../classes/environment/windowLayerMode.ts";
import { getSpatialGraph } from "../../../classes/environment/workspaceLayoutStore.ts";
import { ICON_CODEPOINTS, type IconName } from "../../../classes/environment/ui/icons.tsx";

/** Where the synthetic hands point from: either side of the IWER default head at 1.6 m. */
export const LEFT_ORIGIN = new THREE.Vector3(-0.15, 1.45, 0);
export const RIGHT_ORIGIN = new THREE.Vector3(0.15, 1.45, 0);

/** The top-level display: the one a grab moves. */
export function rootDisplayId(): string | null {
  const graph = getSpatialGraph();
  const node = Object.values(graph?.nodes ?? {}).find((node) =>
    node.kind === "display" && node.parentId == null
  );
  return node?.id ?? null;
}

export function worldOf(object: THREE.Object3D) {
  object.updateWorldMatrix(true, false);
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  object.matrixWorld.decompose(position, quaternion, scale);
  return {
    position,
    quaternion,
    scale,
    right: new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion),
  };
}

export function aim(
  ctx: PlaytestContext,
  hand: "left" | "right",
  from: THREE.Vector3,
  to: THREE.Vector3,
) {
  aimAt(ctx.t.input, hand, [from.x, from.y, from.z], [to.x, to.y, to.z]);
}

export function squeeze(ctx: PlaytestContext, hand: Hand, down: boolean) {
  (ctx.t.input[hand] as HandState).squeeze = down;
}

export function display(ctx: PlaytestContext): THREE.Object3D {
  const id = rootDisplayId();
  if (id == null) throw new Error("no top-level display in the layout");
  const object = ctx.nodeObject(id);
  if (object == null) throw new Error(`${id} is not in the scene`);
  return object;
}

/**
 * The display's own toolbar, if it is selected. Displays attached under it are skipped: their
 * toolbars are in its subtree too.
 */
export function toolbarOf(object: THREE.Object3D): THREE.Object3D | null {
  const own = object.userData?.spatialElementId;
  const search = (node: THREE.Object3D): THREE.Object3D | null => {
    for (const child of node.children) {
      // Every node keeps its toolbar mounted; only the selected one's shows.
      if (child.userData?.spatialContextToolbar) {
        if (child.visible) return child;
        continue;
      }
      const id = child.userData?.spatialElementId;
      if (id != null && id !== own) continue;
      const found = search(child);
      if (found != null) return found;
    }
    return null;
  };
  return search(object);
}

export type Hand = "left" | "right";

/**
 * Points a laser at `target` from `from` and pulls the trigger once. The left hand is parked
 * afterwards; the right one stays put (it holds the wrist menu, which `faceWristMenu` restores).
 * The right hand is for windows anchored to the left one, which move when the left hand aims.
 */
export async function laserClick(
  ctx: PlaytestContext,
  target: THREE.Vector3,
  hand: Hand = "left",
  from: THREE.Vector3 = hand === "left" ? LEFT_ORIGIN : RIGHT_ORIGIN,
) {
  aim(ctx, hand, from, target);
  await ctx.settle();
  ctx.t.input[hand].trigger = true;
  await ctx.frames(2);
  ctx.t.input[hand].trigger = false;
  await ctx.settle();
  if (hand === "left") ctx.t.parkLeftHand();
}

/** Laser-grabs the top-level display and slides it `distance` m along its right axis. */
export async function laserDrag(ctx: PlaytestContext, distance: number) {
  const target = display(ctx);
  const before = worldOf(target).position;
  const shift = worldOf(target).right.multiplyScalar(distance);
  aim(ctx, "left", LEFT_ORIGIN, before);
  await ctx.settle();
  squeeze(ctx, "left", true);
  await ctx.frames(3);
  for (let i = 1; i <= 10; i++) {
    const offset = shift.clone().multiplyScalar(i / 10);
    aim(ctx, "left", LEFT_ORIGIN.clone().add(offset), before.clone().add(offset));
    await ctx.frames(1);
  }
  await ctx.frames(3);
  squeeze(ctx, "left", false);
  await ctx.settle();
  ctx.t.parkLeftHand();
  return worldOf(display(ctx)).position.distanceTo(before);
}

/** First step of most scripts: show the windows from the wrist and wait for the display. */
export const showWindows: PlaytestStep = {
  name: "show-windows",
  run: async (ctx) => {
    await ctx.t.faceWristMenu();
    if (!getWindowLayerVisible()) await ctx.t.clickWristMenu(WRIST_MAIN.layout);
    await ctx.waitFor(getWindowLayerVisible, "the wrist's windows tile shows the window layer");
    await ctx.waitFor(() => rootDisplayId() != null, "the layout has a top-level display");
    const id = rootDisplayId();
    if (id != null) await ctx.waitFor(() => ctx.nodeObject(id), `${id} is in the scene`);
    ctx.note(`display: ${id}`);
    // Lower the wrist out of the way: held up in front of the face it sits on the path of clicks
    // aimed at tilted windows (the keyboard's settings) from in front of them. Steps that use the
    // wrist hold it up again (faceWristMenu).
    ctx.t.input.right.position = [0.35, 0.9, -0.1];
    ctx.t.input.right.quaternion = [0, 0, 0, 1];
    await ctx.settle();
  },
};

/** Turns the IWER head by `yaw` radians about +y (0 looks down -z). */
export function turnHead(ctx: PlaytestContext, yaw: number) {
  const device = (ctx.host as unknown as {
    xrDevice: { quaternion: { set(x: number, y: number, z: number, w: number): void } };
  }).xrDevice;
  const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  device.quaternion.set(turn.x, turn.y, turn.z, turn.w);
}

/** The pill labelled `label` in the settings section labelled `section` of `root`'s toolbar. */
export function pill(
  ctx: PlaytestContext,
  section: string,
  label: string,
  root: THREE.Object3D = display(ctx),
): THREE.Object3D | null {
  let scope: THREE.Object3D | null = ctx.textObject(root, section);
  while (scope != null) {
    const found = ctx.textObject(scope, label);
    if (found != null) return found;
    scope = scope.parent;
  }
  return null;
}

/**
 * Waits (up to a second of frames) until `object` stops moving, so a click doesn't land where a
 * panel that is still springing open will not be: on a slow machine (CI's software GL) a click
 * right after opening can miss.
 */
export async function steady(ctx: PlaytestContext, object: THREE.Object3D) {
  const key = () => {
    const { position, scale } = worldOf(object);
    return [...position.toArray(), scale.x].map((v) => v.toFixed(4)).join(",");
  };
  let last = key();
  let still = 0;
  for (let i = 0; i < 240 && still < 3; i++) {
    await ctx.frames(1);
    const now = key();
    still = now === last ? still + 1 : 0;
    last = now;
  }
}

export async function press(
  ctx: PlaytestContext,
  section: string,
  label: string,
  root: THREE.Object3D = display(ctx),
  hand: Hand = "left",
) {
  const target = pill(ctx, section, label, root);
  if (!ctx.expect(target, `the ${section} section has a ${label} pill`)) return false;
  await steady(ctx, target!);
  if (hand === "left") {
    await ctx.clickObject(target!, root);
  } else {
    // Straight on, from 0.6 m in front of the pill, like `clickObject`.
    const point = worldOf(target!).position;
    const facing = worldOf(root).quaternion;
    const from = new THREE.Vector3(0, 0, 0.6).applyQuaternion(facing).add(point);
    await laserClick(ctx, point, "right", from);
  }
  return true;
}

/** Laser-clicks `point` straight on, from 0.6 m in front of `root`'s face. */
async function clickOnFace(ctx: PlaytestContext, point: THREE.Vector3, root: THREE.Object3D) {
  const facing = worldOf(root).quaternion;
  const from = new THREE.Vector3(0, 0, 0.6).applyQuaternion(facing).add(point);
  await laserClick(ctx, point, "left", from);
}

/** Flips the toggle row labelled `label` (`GridToggle`, `SpatialSettingsToggle`) by clicking it. */
export async function flip(
  ctx: PlaytestContext,
  label: string,
  root: THREE.Object3D = display(ctx),
) {
  const text = ctx.textObject(root, label);
  if (!ctx.expect(text, `the settings have a ${label} toggle`)) return false;
  await steady(ctx, text!);
  await clickOnFace(ctx, worldOf(text!).position, root);
  return true;
}

/**
 * Clicks the slider labelled `label` (`GridSlider`, `SpatialSettingsSlider`) at `fraction` of its
 * track, 0 at the left end. The track is the label's nearest ancestor that also holds the value
 * readout, and its local x runs -0.5..0.5 across it (as `sliderFractionFromEvent` reads it).
 */
export async function slide(
  ctx: PlaytestContext,
  label: string,
  fraction: number,
  root: THREE.Object3D = display(ctx),
) {
  const text = ctx.textObject(root, label);
  if (!ctx.expect(text, `the settings have a ${label} slider`)) return false;
  let track: THREE.Object3D | null = text!.parent;
  const textsUnder = (node: THREE.Object3D) => {
    let count = 0;
    node.traverse((object) => {
      if (object.userData?.raythreeUiText != null) count++;
    });
    return count;
  };
  while (track != null && textsUnder(track) < 2) track = track.parent;
  if (!ctx.expect(track, `the ${label} slider has a track`)) return false;
  await steady(ctx, track!);
  track!.updateWorldMatrix(true, false);
  const point = track!.localToWorld(new THREE.Vector3(fraction - 0.5, 0, 0));
  await clickOnFace(ctx, point, root);
  return true;
}

/** Selects `root` (by pointing at it) so its toolbar shows; returns the toolbar. */
export async function select(
  ctx: PlaytestContext,
  root: THREE.Object3D = display(ctx),
  hand: Hand = "left",
) {
  if (toolbarOf(root) == null) {
    aim(ctx, hand, hand === "left" ? LEFT_ORIGIN : RIGHT_ORIGIN, worldOf(root).position);
    await ctx.settle();
    if (hand === "left") ctx.t.parkLeftHand();
  }
  await ctx.waitFor(() => toolbarOf(root), "pointing at the window selects it");
  return toolbarOf(root);
}

/** Clicks the toolbar button showing `icon` on `root`. */
export async function toolbarButton(
  ctx: PlaytestContext,
  icon: IconName,
  root: THREE.Object3D = display(ctx),
  hand: Hand = "left",
) {
  const toolbar = await select(ctx, root, hand);
  if (toolbar == null) return false;
  const glyph = ctx.textObject(toolbar, String.fromCodePoint(ICON_CODEPOINTS[icon]));
  if (!ctx.expect(glyph, `the toolbar has a ${icon} button`)) return false;
  await laserClick(ctx, worldOf(glyph!).position, hand);
  return true;
}

/** Opens `root`'s settings from its toolbar's settings button. */
export async function openSettings(
  ctx: PlaytestContext,
  root: THREE.Object3D = display(ctx),
  hand: Hand = "left",
) {
  if (ctx.textObject(root, "Opacity") != null) return true;
  if (!await toolbarButton(ctx, "settings", root, hand)) return false;
  return await ctx.waitFor(
    () => ctx.textObject(root, "Opacity"),
    "the toolbar's settings button opens the window's settings",
  );
}

/**
 * The floating Settings window when it is open, drawn in webxr's own scene (as `--novr` runs it;
 * in VR it is `settingsUi`'s, see `lib/split.ts`).
 */
export function settingsWindow(ctx: PlaytestContext): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  ctx.scene().traverse((object) => {
    if (found == null && object.userData?.settingsWindowOverlay === true) found = object;
  });
  if (found == null) return null;
  const window = found as THREE.Object3D;
  for (let node: THREE.Object3D | null = window; node != null; node = node.parent) {
    if (!node.visible) return null;
  }
  return window;
}

/** A part of the Settings window: what is on its sidebar can be on the page as well. */
export function settingsPart(
  ctx: PlaytestContext,
  part: "settingsSidebar" | "settingsPage",
): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  settingsWindow(ctx)?.traverse((object) => {
    if (object.userData?.[part] === true) found ??= object;
  });
  return found;
}

/** Clicks `label` in the sidebar once it is there. */
export async function settingsSidebarClick(ctx: PlaytestContext, label: string) {
  const find = () => {
    const sidebar = settingsPart(ctx, "settingsSidebar");
    return sidebar && ctx.textObject(sidebar, label);
  };
  if (!await ctx.waitFor(find, `the Settings sidebar has ${label}`)) return false;
  await steady(ctx, find()!);
  await ctx.clickObject(find()!, settingsWindow(ctx)!);
  return true;
}

/**
 * Opens the Settings window from the wrist's Settings tile and, given `page`, picks that page:
 * "Text", "Mods" for the list of mods, or "Mods/VRChat/OSC" for a mod's page (the last part only
 * for a mod with several). Waits for `row` (a row title on that page) to show. Returns the window.
 */
export async function openSettingsWindow(
  ctx: PlaytestContext,
  page?: string,
  row?: string,
): Promise<THREE.Object3D | null> {
  if (settingsWindow(ctx) == null) {
    await ctx.t.faceWristMenu();
    await ctx.t.clickWristMenu(WRIST_MAIN.settings);
  }
  if (!await ctx.waitFor(() => settingsWindow(ctx), "the wrist's Settings tile opens Settings")) {
    return null;
  }
  const window = settingsWindow(ctx)!;
  if (page != null) {
    const [side, mod, tab] = page === "Mods"
      ? ["Mods", "All Mods"]
      : page.startsWith("Mods/")
      ? page.split("/")
      : ["PetPlay", page];
    if (!await settingsSidebarClick(ctx, side!)) return null;
    if (mod != null && !await settingsSidebarClick(ctx, mod)) return null;
    if (tab != null) {
      if (!await ctx.waitFor(() => ctx.textObject(window, tab), `${mod} has the tab ${tab}`)) {
        return null;
      }
      await ctx.clickObject(ctx.textObject(window, tab)!, window);
    }
    const shown = () => {
      const part = settingsPart(ctx, "settingsPage");
      return part && ctx.textObject(part, row!);
    };
    if (row != null && !await ctx.waitFor(shown, `the ${page} page shows ${row}`)) return null;
  }
  return window;
}

/** Clicks the control labelled `label` in the Settings window row titled `row`. */
export async function settingsControl(ctx: PlaytestContext, row: string, label: string) {
  const window = settingsWindow(ctx);
  if (!ctx.expect(window, "the Settings window is open")) return false;
  const target = pill(ctx, row, label, settingsPart(ctx, "settingsPage")!);
  if (!ctx.expect(target, `the ${row} row has ${label}`)) return false;
  await steady(ctx, target!);
  await ctx.clickObject(target!, window!);
  return true;
}

/** Flips a switch row in the Settings window: the whole tile is the switch. */
export async function settingsToggle(ctx: PlaytestContext, row: string) {
  const window = settingsWindow(ctx);
  if (!ctx.expect(window, "the Settings window is open")) return false;
  const title = ctx.textObject(settingsPart(ctx, "settingsPage")!, row);
  if (!ctx.expect(title, `the Settings window has a ${row} row`)) return false;
  await steady(ctx, title!);
  await ctx.clickObject(title!, window!);
  return true;
}

/** Clicks a Settings row's slider at `fraction` of its track (0 is the left end, 1 the right). */
export async function settingsSlide(ctx: PlaytestContext, row: string, fraction: number) {
  const window = settingsWindow(ctx);
  if (!ctx.expect(window, "the Settings window is open")) return false;
  let track: THREE.Object3D | null = null;
  for (
    let scope = ctx.textObject(settingsPart(ctx, "settingsPage")!, row);
    scope != null && track == null;
    scope = scope.parent
  ) {
    scope.traverse((object) => {
      if (track == null && object.userData?.petplaySlider === true) track = object;
    });
  }
  if (!ctx.expect(track, `the ${row} row has a slider`)) return false;
  const slider = track as unknown as THREE.Object3D;
  await steady(ctx, slider);
  // A ray exactly on the track's edge can miss it: stay a hair inside (it still snaps to the end).
  const inside = Math.min(0.99, Math.max(0.01, fraction));
  // A uikit container's local x runs -0.5..0.5 across its width (`sliderFractionFromEvent`).
  // uikit takes only its own components as children, so the target sits in the scene instead.
  slider.updateWorldMatrix(true, false);
  const scene = ctx.scene();
  const marker = new THREE.Object3D();
  marker.position.copy(
    scene.worldToLocal(slider.localToWorld(new THREE.Vector3(inside - 0.5, 0, 0))),
  );
  scene.add(marker);
  marker.updateWorldMatrix(true, false);
  try {
    await ctx.clickObject(marker, window!);
  } finally {
    scene.remove(marker);
  }
  return true;
}

export async function closeSettingsWindow(ctx: PlaytestContext) {
  setSettingsWindowOpen(false);
  await ctx.settle();
}
