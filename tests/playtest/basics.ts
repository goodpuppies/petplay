/**
 * Basic interactions on every kind of grabbable surface, in the split UI VR runs (`lib/split.ts`):
 * a display (drawn by webxr), the Settings window (settingsUi) and the wrist menu (chromeUi).
 * Each step does one thing a user does all the time and checks a measurable result, so an update
 * that silently breaks it fails here:
 *
 * - the laser aimed at a surface gives that surface's actor the ray;
 * - squeeze + move carries it;
 * - squeeze + trigger + pulling the hand back shrinks it;
 * - squeeze + stick forward pushes it away.
 *
 * Every step checks first that its aim lands (the focus), so none can pass without reaching its
 * target. Run with `deno task playtest basics`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { isHandGrabbing } from "../../classes/environment/oneHandScale.ts";
import { setSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";
import { aim, display, showWindows, squeeze, worldOf } from "./lib/steps.ts";
import { type Split, useSplit } from "./lib/split.ts";

/** Where a target is: its centre, the side it faces the head from, and a size to compare. */
type Pose = { center: THREE.Vector3; toward: THREE.Vector3; size: number };

type Target = {
  name: string;
  /** The arbiter source id that should get the ray. */
  source: string;
  /** What the stick does while it is held; `null` when the stick has no job on this target. */
  stick: "push" | null;
  prepare?: (ctx: PlaytestContext, split: Split) => Promise<boolean>;
  pose: (ctx: PlaytestContext, split: Split) => Promise<Pose | null>;
  grabbed: (ctx: PlaytestContext, split: Split) => Promise<boolean>;
};

/** Hand distance from a target when it is laser-grabbed. */
const REACH = 0.4;
const GRAB_FRAMES = 12;

function headPosition(ctx: PlaytestContext): THREE.Vector3 {
  const { position } = (ctx.host as unknown as {
    xrDevice: { position: { x: number; y: number; z: number } };
  }).xrDevice;
  return new THREE.Vector3(position.x, position.y, position.z);
}

/** `normal`, flipped if need be to point from `center` towards the head. */
function towardHead(ctx: PlaytestContext, center: THREE.Vector3, normal: THREE.Vector3) {
  const toHead = headPosition(ctx).sub(center);
  return normal.dot(toHead) >= 0 ? normal.clone() : normal.clone().negate();
}

async function surfacePose(
  ctx: PlaytestContext,
  split: Split,
  prefix: string,
): Promise<Pose | null> {
  const surface = await split.surface(prefix);
  if (!surface) return null;
  return {
    center: surface.center,
    toward: towardHead(ctx, surface.center, surface.normal),
    size: surface.width,
  };
}

const TARGETS: Target[] = [
  {
    name: "display",
    source: "webxr",
    stick: "push",
    pose: (ctx) => {
      const { position, quaternion, scale } = worldOf(display(ctx));
      const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion);
      return Promise.resolve({
        center: position,
        toward: towardHead(ctx, position, normal),
        size: scale.x,
      });
    },
    grabbed: () => Promise.resolve(isHandGrabbing("left")),
  },
  {
    name: "settings",
    source: "settings",
    stick: "push",
    prepare: async (ctx, split) => {
      setSettingsWindowOpen(true);
      return await ctx.waitFor(
        async () => await split.surface("settings:") != null,
        "the Settings window opens in settingsUi and reaches the arbiter",
        10000,
      );
    },
    pose: (ctx, split) => surfacePose(ctx, split, "settings:"),
    grabbed: async (_ctx, split) => {
      const status = await split.ask<{ hands: { left: { grabCaptured: boolean } } | null }>(
        split.settings!,
        "GETSETTINGSUI",
      );
      return status.hands?.left.grabCaptured === true;
    },
  },
  {
    name: "wrist",
    source: "chrome",
    stick: null,
    pose: (ctx, split) => surfacePose(ctx, split, "chrome:"),
    grabbed: async (_ctx, split) => {
      const status = await split.ask<{ grabbing?: { left: boolean } }>(split.chrome, "GETCHROMEUI");
      return status.grabbing?.left === true;
    },
  },
];

/**
 * Laser-grabs `target` with the left hand from {@link REACH} in front of it. Returns where the hand
 * is and what it aims at, or null (with a failed expectation) when the aim or the grab misses.
 */
async function grab(ctx: PlaytestContext, split: Split, target: Target) {
  if (target.prepare && !await target.prepare(ctx, split)) return null;
  const pose = await target.pose(ctx, split);
  if (!ctx.expect(pose, `${target.name} is in the scene`)) return null;
  const hand = pose!.center.clone().addScaledVector(pose!.toward, REACH);
  aim(ctx, "left", hand, pose!.center);
  await ctx.frames(8);
  const focus = split.focus("left");
  if (
    !ctx.expect(
      focus === target.source,
      `aiming at the ${target.name} gives ${target.source} the ray (it went to ${focus})`,
    )
  ) return null;
  squeeze(ctx, "left", true);
  await ctx.frames(GRAB_FRAMES);
  if (!ctx.expect(await target.grabbed(ctx, split), `the squeeze grabs the ${target.name}`)) {
    squeeze(ctx, "left", false);
    return null;
  }
  return { pose: pose!, hand, aimAt: pose!.center.clone() };
}

async function release(ctx: PlaytestContext) {
  const input = ctx.t.input.left;
  input.trigger = false;
  input.joystickY = 0;
  squeeze(ctx, "left", false);
  await ctx.frames(10);
  ctx.t.parkLeftHand();
  await ctx.frames(4);
}

function stepsFor(target: Target): PlaytestStep[] {
  const steps: PlaytestStep[] = [
    {
      name: `${target.name}-grab-moves`,
      run: async (ctx) => {
        const split = await useSplit(ctx);
        if (!split) return;
        const held = await grab(ctx, split, target);
        if (!held) return;
        try {
          // Carry it 10 cm sideways (relative to the head), keeping the aim parallel.
          const side = new THREE.Vector3(0, 1, 0).cross(held.pose.toward).normalize();
          for (let i = 1; i <= 10; i++) {
            const offset = side.clone().multiplyScalar(0.01 * i);
            aim(ctx, "left", held.hand.clone().add(offset), held.aimAt.clone().add(offset));
            await ctx.frames(2);
          }
          await ctx.frames(10);
        } finally {
          await release(ctx);
        }
        const after = await target.pose(ctx, split);
        const moved = after ? after.center.distanceTo(held.pose.center) : 0;
        ctx.note(`moved ${(moved * 100).toFixed(1)} cm for a 10 cm carry`);
        ctx.expect(
          moved > 0.06,
          `squeeze + move carries the ${target.name} (it moved ${(moved * 100).toFixed(1)} cm)`,
        );
      },
    },
    {
      name: `${target.name}-trigger-resize`,
      run: async (ctx) => {
        const split = await useSplit(ctx);
        if (!split) return;
        const held = await grab(ctx, split, target);
        if (!held) return;
        try {
          ctx.t.input.left.trigger = true;
          await ctx.frames(6);
          for (let i = 1; i <= 10; i++) {
            const hand = held.hand.clone().addScaledVector(held.pose.toward, 0.015 * i);
            aim(ctx, "left", hand, held.aimAt);
            await ctx.frames(2);
          }
          await ctx.frames(10);
        } finally {
          await release(ctx);
        }
        const after = await target.pose(ctx, split);
        const ratio = after ? after.size / held.pose.size : 1;
        ctx.note(
          `size x${ratio.toFixed(2)} for a 15 cm pull (about x${
            Math.exp(-0.45).toFixed(2)
          } expected)`,
        );
        ctx.expect(
          ratio < 0.85,
          `squeeze + trigger + pulling back shrinks the ${target.name} (x${ratio.toFixed(2)})`,
        );
      },
    },
  ];
  if (target.stick === "push") {
    steps.push({
      name: `${target.name}-stick-push`,
      run: async (ctx) => {
        const split = await useSplit(ctx);
        if (!split) return;
        const held = await grab(ctx, split, target);
        if (!held) return;
        try {
          ctx.t.input.left.joystickY = 1;
          await ctx.frames(60);
          ctx.t.input.left.joystickY = 0;
          await ctx.frames(10);
        } finally {
          await release(ctx);
        }
        const after = await target.pose(ctx, split);
        const before = held.pose.center.distanceTo(held.hand);
        const now = after ? after.center.distanceTo(held.hand) : before;
        ctx.note(
          `distance from the hand ${(before * 100).toFixed(0)} -> ${(now * 100).toFixed(0)} cm`,
        );
        ctx.expect(
          now - before > 0.03,
          `squeeze + stick forward pushes the ${target.name} away (${
            ((now - before) * 100).toFixed(1)
          } cm)`,
        );
      },
    });
  }
  return steps;
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "split-ui-starts",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split) return;
      const surfaces = await split.surfaces();
      ctx.note(
        `surfaces: ${surfaces.map((s) => `${s.id} ${(s.width * 100).toFixed(0)} cm`).join(", ")}`,
      );
      const texts = await split.texts("chrome:");
      ctx.note(`wrist texts: ${texts.map((t) => t.text).join(" | ")}`);
      ctx.expect(texts.length > 0, "the wrist menu draws text");
    },
  },
  ...TARGETS.flatMap(stepsFor),
  {
    name: "cleanup",
    run: async () => {
      setSettingsWindowOpen(false);
      await Promise.resolve();
    },
  },
];
