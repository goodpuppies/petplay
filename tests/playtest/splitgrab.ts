/**
 * Split-UI grab playtest: with the wrist menu in its own `chromeUi` actor (as in VR since the
 * split), one squeeze must grab in one place. The left hand sits at the wrist menu, in reach of
 * the menu's grab box, while its laser points at a display; squeezing must grab the display (the
 * laser's target) and not also the wrist menu.
 *
 * `--novr` has no decoupled renderer to arbitrate ray focus between webxr and chromeUi, so a
 * stand-in (`lib/arbiterRig.ts`) runs the real arbiter on the real scene packets with this
 * script's controller rays, and `classes/splitUiTestHooks.ts` starts chromeUi against it.
 *
 * The same rig runs `settingsUi`, where a squeeze on the Settings window plus the trigger resizes it.
 *
 * Run with `deno task playtest splitgrab`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { getSplitUiHooks } from "../../classes/splitUiTestHooks.ts";
import { isHandGrabbing } from "../../classes/environment/oneHandScale.ts";
import { setSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";
import { getWindowLayerVisible } from "../../classes/environment/windowLayerMode.ts";
import { aim, display, showWindows, squeeze, worldOf } from "./lib/steps.ts";

type Rig = { rig: string; webxr: string; chrome: string; settings: string | null };
type SettingsStatus = {
  open: boolean;
  window: { position: number[]; scale: number } | null;
  hands: { left: { focused: boolean; grabCaptured: boolean } } | null;
};
type FocusSnapshot = { left: { sourceId: string | null }; right: { sourceId: string | null } };
type Outcome = { focus: string | null; display: boolean; wrist: boolean };

const GRAB_FRAMES = 12;

/** The left controller's target ray, as webxr forwards it (no laser offset in a playtest). */
function leftRay(ctx: PlaytestContext): number[] {
  const hand = ctx.t.input.left;
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...hand.position),
    new THREE.Quaternion(...hand.quaternion),
    new THREE.Vector3(1, 1, 1),
  ).toArray();
}

async function ask<T>(target: string, type: string, payload: unknown = null): Promise<T> {
  return await PostMan.PostMessage({ target, type, payload }, true) as T;
}

/** Waits `count` frames, arbitrating the left ray each frame like the renderer's vsync loop. */
async function pump(ctx: PlaytestContext, rig: Rig, count: number): Promise<string | null> {
  let focus: string | null = null;
  for (let i = 0; i < count; i++) {
    await ctx.frames(1);
    const reply = await ask<{ focus?: FocusSnapshot }>(rig.rig, "RAYS", {
      left: leftRay(ctx),
      right: null,
    });
    focus = reply.focus?.left.sourceId ?? null;
  }
  return focus;
}

type Panel = {
  center: THREE.Vector3;
  right: THREE.Vector3;
  up: THREE.Vector3;
  normal: THREE.Vector3;
  half: number;
};

/** chromeUi's wrist panel as the arbiter tests rays against it (a unit quad scaled to size). */
async function wristPanel(ctx: PlaytestContext, rig: Rig): Promise<Panel | null> {
  const { surfaces } = await ask<{ surfaces: { id: string; matrix: number[] }[] }>(
    rig.rig,
    "GETRIG",
  );
  const surface = surfaces.find((s) => s.id.startsWith("chrome:"));
  if (!ctx.expect(surface, "the arbiter has chromeUi's wrist panel")) return null;
  const m = new THREE.Matrix4().fromArray(surface!.matrix);
  const center = new THREE.Vector3().setFromMatrixPosition(m);
  const right = new THREE.Vector3().setFromMatrixColumn(m, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(m, 1);
  const normal = new THREE.Vector3().setFromMatrixColumn(m, 2).normalize();
  const half = Math.min(right.length(), up.length()) / 2;
  return { center, right: right.normalize(), up: up.normalize(), normal, half };
}

async function wristGrabbed(rig: Rig): Promise<boolean> {
  const status = await ask<{ grabbing?: { left: boolean } }>(rig.chrome, "GETCHROMEUI");
  return status.grabbing?.left === true;
}

/** Starts chromeUi against a fresh arbiter rig; the wrist menu leaves webxr's scene. */
async function attach(ctx: PlaytestContext): Promise<Rig | null> {
  const hooks = getSplitUiHooks();
  if (!ctx.expect(hooks, "webxr registered the split-UI hooks")) return null;
  const device = (ctx.host as unknown as {
    xrDevice: { position: THREE.Vector3; quaternion: THREE.Quaternion };
  }).xrDevice;
  // chromeUi places the wrist menu and fades it by the OpenVR head pose webxr forwards.
  ctx.t.input.hmd = {
    position: [device.position.x, device.position.y, device.position.z],
    quaternion: [
      device.quaternion.x,
      device.quaternion.y,
      device.quaternion.z,
      device.quaternion.w,
    ],
  };
  const rig = String(await PostMan.create("./lib/arbiterRig.ts", import.meta.url));
  const windowsShown = getWindowLayerVisible();
  const { webxr, chrome, settings } = await hooks!.attach(rig);
  if (!ctx.expect(chrome, "chromeUi started")) return null;
  await ask(rig, "STARTRIG", { webxr });
  const ids = { rig, webxr, chrome: chrome!, settings };
  const bothSources = async () => {
    await pump(ctx, ids, 1);
    const status = await ask<{ sources: string[] }>(rig, "GETRIG");
    return status.sources.includes("webxr") && status.sources.includes("chrome");
  };
  if (!await ctx.waitFor(bothSources, "the rig receives webxr's and chromeUi's scenes", 10000)) {
    return null;
  }
  await ctx.settle();
  if (
    !ctx.expect(
      getWindowLayerVisible() === windowsShown,
      "moving the wrist menu to chromeUi leaves the windows as they were",
    )
  ) return null;
  return ids;
}

async function detach(ctx: PlaytestContext, rig: Rig | null) {
  squeeze(ctx, "left", false);
  trigger(ctx, "left", false);
  await ctx.frames(4);
  await getSplitUiHooks()?.detach();
  ctx.t.input.hmd = null;
  if (rig) {
    await ask(rig.rig, "STOPRIG").catch(() => {});
    await PostMan.shutdown(rig.rig as never).catch(() => {});
  }
}

function trigger(ctx: PlaytestContext, hand: "left" | "right", down: boolean) {
  (ctx.t.input[hand] as { trigger: boolean }).trigger = down;
}

function headPosition(ctx: PlaytestContext): THREE.Vector3 {
  const { position } = (ctx.host as unknown as {
    xrDevice: { position: { x: number; y: number; z: number } };
  }).xrDevice;
  return new THREE.Vector3(position.x, position.y, position.z);
}

/** Squeezes the left hand where it is, and reports where the ray focus was and what got grabbed. */
async function grab(ctx: PlaytestContext, rig: Rig): Promise<Outcome> {
  const focus = await pump(ctx, rig, 6);
  squeeze(ctx, "left", true);
  await pump(ctx, rig, GRAB_FRAMES);
  const outcome = { focus, display: isHandGrabbing("left"), wrist: await wristGrabbed(rig) };
  squeeze(ctx, "left", false);
  await pump(ctx, rig, 8);
  return outcome;
}

const describe = (o: Outcome) =>
  `focus ${o.focus ?? "none"} -> ${
    o.display && o.wrist ? "BOTH" : o.display ? "display" : o.wrist ? "wrist menu" : "nothing"
  }`;

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "grab-at-wrist-aiming-at-display",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      const target = worldOf(display(ctx)).position;
      const rig = await attach(ctx);
      try {
        if (!rig) return;
        await pump(ctx, rig, 4);
        const panel = await wristPanel(ctx, rig);
        if (!panel) return;
        const { center, right, up, normal, half } = panel;
        ctx.note(
          `wrist panel at ${center.toArray().map((v) => v.toFixed(2))}, ${
            (half * 200).toFixed(1)
          } cm wide; display at ${target.toArray().map((v) => v.toFixed(2))}`,
        );
        // The arbiter must see the panel where chromeUi draws it, or nothing here reaches it.
        aim(ctx, "left", center.clone().addScaledVector(normal, 0.3), center);
        const onMenu = await pump(ctx, rig, 8);
        if (
          !ctx.expect(onMenu === "chrome", `aiming at the wrist menu focuses chromeUi (${onMenu})`)
        ) {
          return;
        }
        // The hand in reach of the menu's grab box: in front of it, in it, and behind it, at its
        // centre and towards its edge, with the laser on the display each time.
        for (const depth of [0.03, 0.01, -0.01, -0.03]) {
          for (const [x, y] of [[0, 0], [0.6, -0.4]]) {
            const from = center.clone()
              .addScaledVector(normal, depth)
              .addScaledVector(right, x * half)
              .addScaledVector(up, y * half);
            aim(ctx, "left", from, target);
            const outcome = await grab(ctx, rig);
            const where = `hand ${
              (depth * 100).toFixed(0)
            } cm off the menu, at (${x}, ${y}) of its half-size`;
            ctx.note(`${where}: ${describe(outcome)}`);
            ctx.expect(!(outcome.display && outcome.wrist), `${where}: one squeeze grabbed both`);
            if (outcome.focus !== "chrome") {
              ctx.expect(
                outcome.display && !outcome.wrist,
                `${where}: the laser is on the display, which the squeeze should grab alone (${
                  describe(outcome)
                })`,
              );
            }
          }
        }
      } finally {
        await detach(ctx, rig);
      }
    },
  },
  {
    name: "squeeze-on-arrival-at-wrist",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      const target = worldOf(display(ctx)).position;
      const rig = await attach(ctx);
      try {
        if (!rig) return;
        await pump(ctx, rig, 4);
        const panel = await wristPanel(ctx, rig);
        if (!panel) return;
        const { center, normal } = panel;
        // Where the hand comes from: the laser on the display beside the menu, or on the menu.
        const fromDisplay = center.clone().add(new THREE.Vector3(0.3, -0.1, 0.1));
        const fromMenu = center.clone().addScaledVector(normal, 0.25);
        for (const depth of [0.02, -0.02]) {
          const spot = center.clone().addScaledVector(normal, depth);
          for (
            const [label, start, aimAt] of [
              ["laser on the display", fromDisplay, target],
              ["laser on the menu", fromMenu, center],
            ] as const
          ) {
            aim(ctx, "left", start, aimAt);
            const before = await pump(ctx, rig, 8);
            // Arrive and squeeze on the same frame, before the arbiter has seen the new pose.
            aim(ctx, "left", spot, target);
            squeeze(ctx, "left", true);
            const after = await pump(ctx, rig, GRAB_FRAMES);
            const outcome = {
              focus: after,
              display: isHandGrabbing("left"),
              wrist: await wristGrabbed(rig),
            };
            squeeze(ctx, "left", false);
            await pump(ctx, rig, 8);
            const where = `from ${label} (${before ?? "none"}) to ${
              (depth * 100).toFixed(0)
            } cm off the menu`;
            ctx.note(`${where}: ${describe(outcome)}`);
            ctx.expect(!(outcome.display && outcome.wrist), `${where}: one squeeze grabbed both`);
          }
        }
      } finally {
        await detach(ctx, rig);
      }
    },
  },
  {
    name: "ray-sweeps-wrist-mid-grab",
    run: async (ctx) => {
      await ctx.t.faceWristMenu();
      const target = worldOf(display(ctx)).position;
      const rig = await attach(ctx);
      try {
        if (!rig) return;
        await pump(ctx, rig, 4);
        const panel = await wristPanel(ctx, rig);
        if (!panel) return;
        // From the head's side of the menu, the ray to the display passes through it.
        const through = panel.center.clone().addScaledVector(
          panel.center.clone().sub(target).normalize(),
          0.15,
        );
        const aside = through.clone().add(new THREE.Vector3(0.35, -0.1, 0));
        aim(ctx, "left", through, target);
        const crossing = await pump(ctx, rig, 8);
        if (
          !ctx.expect(
            crossing === "chrome",
            `the ray through the menu focuses chromeUi (${crossing})`,
          )
        ) {
          return;
        }
        aim(ctx, "left", aside, target);
        const before = await pump(ctx, rig, 6);
        squeeze(ctx, "left", true);
        await pump(ctx, rig, GRAB_FRAMES);
        ctx.expect(isHandGrabbing("left"), `the squeeze grabs the display (focus ${before})`);
        // Carry the display so the laser crosses the wrist menu on its way.
        for (let i = 1; i <= 10; i++) {
          aim(ctx, "left", aside.clone().lerp(through, i / 10), target);
          await pump(ctx, rig, 2);
        }
        const focus = await pump(ctx, rig, 6);
        const outcome = { focus, display: isHandGrabbing("left"), wrist: await wristGrabbed(rig) };
        ctx.note(`after the sweep: ${describe(outcome)}`);
        ctx.expect(outcome.display, "the display stays grabbed");
        ctx.expect(!outcome.wrist, "the held squeeze does not also grab the wrist menu");
      } finally {
        await detach(ctx, rig);
      }
    },
  },
  {
    name: "settings-trigger-resize",
    run: async (ctx) => {
      const rig = await attach(ctx);
      try {
        if (!rig) return;
        if (!ctx.expect(rig.settings, "settingsUi started")) return;
        const settings = rig.settings!;
        const status = () => ask<SettingsStatus>(settings, "GETSETTINGSUI");
        setSettingsWindowOpen(true);
        const shown = await ctx.waitFor(
          async () => {
            await pump(ctx, rig, 1);
            const { surfaces } = await ask<{ surfaces: { id: string }[] }>(rig.rig, "GETRIG");
            return (await status()).window != null &&
              surfaces.some((s) => s.id.startsWith("settings:"));
          },
          "the Settings window opens in settingsUi and reaches the arbiter",
          10000,
        );
        if (!shown) return;
        const { surfaces } = await ask<{ surfaces: { id: string; matrix: number[] }[] }>(
          rig.rig,
          "GETRIG",
        );
        const surface = surfaces.find((s) => s.id.startsWith("settings:"))!;
        const center = new THREE.Vector3().setFromMatrixPosition(
          new THREE.Matrix4().fromArray(surface.matrix),
        );
        const toHead = headPosition(ctx).sub(center).normalize();
        const handAt = (distance: number) => center.clone().addScaledVector(toHead, distance);
        // Laser-grab from 40 cm, then pull the hand 15 cm further away with the trigger held.
        aim(ctx, "left", handAt(0.4), center);
        const focus = await pump(ctx, rig, 8);
        if (!ctx.expect(focus === "settings", `aiming at Settings focuses settingsUi (${focus})`)) {
          return;
        }
        const before = (await status()).window!.scale;
        squeeze(ctx, "left", true);
        await pump(ctx, rig, GRAB_FRAMES);
        if (
          !ctx.expect(
            (await status()).hands?.left.grabCaptured,
            "the squeeze grabs the Settings window",
          )
        ) return;
        trigger(ctx, "left", true);
        await pump(ctx, rig, 6);
        for (let i = 1; i <= 10; i++) {
          aim(ctx, "left", handAt(0.4 + 0.015 * i), center);
          await pump(ctx, rig, 2);
        }
        await pump(ctx, rig, 10);
        const after = (await status()).window!.scale;
        trigger(ctx, "left", false);
        await pump(ctx, rig, 4);
        squeeze(ctx, "left", false);
        await pump(ctx, rig, 8);
        const ratio = after / before;
        ctx.note(
          `Settings scale ${before.toFixed(3)} -> ${after.toFixed(3)} (x${ratio.toFixed(2)}; ` +
            `a 15 cm pull should give about x${Math.exp(-0.15 * 3).toFixed(2)})`,
        );
        ctx.expect(
          ratio < 0.85,
          `grab + trigger + pulling away shrinks the Settings window (x${ratio.toFixed(2)})`,
        );
      } finally {
        setSettingsWindowOpen(false);
        await detach(ctx, rig);
      }
    },
  },
];
