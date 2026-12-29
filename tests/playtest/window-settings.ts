/**
 * Window settings playtest: open a window's settings from its toolbar and use each control,
 * checking the layout follows (opacity and curve sliders, laser mouse, auto-hide, reset pose,
 * anchoring to the head).
 *
 * Run with `deno task playtest window-settings`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestStep } from "../../utils/playtest.ts";
import {
  editSpatialGraph,
  getSpatialGraph,
} from "../../classes/environment/workspaceLayoutStore.ts";
import { commitNodeTransform } from "../../classes/environment/spatialGraph.ts";
import {
  display,
  flip,
  openSettings,
  press,
  rootDisplayId,
  showWindows,
  slide,
  turnHead,
  worldOf,
} from "./lib/steps.ts";

function node() {
  const id = rootDisplayId();
  return id == null ? undefined : getSpatialGraph()?.nodes[id];
}

/**
 * Clicks a slider at `on` (a fraction of its track) and waits for `check`, then at `off` and waits
 * for it to clear.
 */
function sliderStep(
  name: string,
  label: string,
  on: number,
  off: number,
  check: () => boolean,
): PlaytestStep {
  return {
    name,
    run: async (ctx) => {
      if (!await openSettings(ctx)) return;
      if (!await slide(ctx, label, on)) return;
      if (!await ctx.waitFor(check, `${label}: clicking the slider at ${on} takes effect`)) return;
      if (!await slide(ctx, label, off)) return;
      await ctx.waitFor(() => !check(), `${label}: clicking it at ${off} puts it back`);
    },
  };
}

const near = (value: number | undefined, target: number) =>
  value != null && Math.abs(value - target) < 0.01;

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "open-settings",
    run: async (ctx) => {
      await openSettings(ctx);
    },
  },
  // Opacity runs 20%..100% and Curve 0..35%, so these fractions land on 50% and 20%.
  sliderStep("opacity", "Opacity", 0.375, 0.99, () => near(node()?.opacity, 0.5)),
  sliderStep("curve", "Curve", 0.2 / 0.35, 0.01, () => near(node()?.curvature, 0.2)),
  {
    name: "mouse",
    run: async (ctx) => {
      if (!await openSettings(ctx)) return;
      // A window without a desktop feed (as here) has no mouse to drive: it says so instead.
      if (ctx.textObject(display(ctx), "Use laser as mouse") == null) {
        ctx.expect(
          ctx.textObject(display(ctx), "View only"),
          "a window with no feed shows View only in place of the Use laser as mouse toggle",
        );
        return;
      }
      if (!await flip(ctx, "Use laser as mouse")) return;
      if (!await ctx.waitFor(() => node()?.mouseBlocked === true, "Use laser as mouse: off")) return;
      if (!await flip(ctx, "Use laser as mouse")) return;
      await ctx.waitFor(() => node()?.mouseBlocked !== true, "Use laser as mouse: back on");
    },
  },
  {
    name: "auto-hide",
    run: async (ctx) => {
      if (!await openSettings(ctx)) return;
      if (!await flip(ctx, "Hide when looking away")) return;
      if (!await ctx.waitFor(() => node()?.autoHide === true, "Hide when looking away: on")) return;
      // This window's own fade, not that of a display attached under it (auto-hide is per window).
      const factor = () => {
        let value: number | undefined;
        display(ctx).traverse((object) => {
          if (value != null || typeof object.userData?.autoHideFactor !== "number") return;
          let owner: THREE.Object3D | null = object;
          while (owner != null && owner.userData?.spatialElementId == null) owner = owner.parent;
          if (owner?.userData.spatialElementId === rootDisplayId()) {
            value = object.userData.autoHideFactor;
          }
        });
        return value;
      };
      try {
        turnHead(ctx, Math.PI / 2);
        await ctx.waitFor(() => factor() === 0, "the window fades out when the head turns away");
        turnHead(ctx, 0);
        await ctx.waitFor(() => factor() === 1, "and back in when the head faces it again");
      } finally {
        turnHead(ctx, 0);
      }
      await ctx.settle();
      if (!await flip(ctx, "Hide when looking away")) return;
      await ctx.waitFor(() => node()?.autoHide !== true, "Hide when looking away: off");
    },
  },
  {
    name: "reset-pose",
    run: async (ctx) => {
      // Tilt it first, so there is something to reset.
      const id = rootDisplayId()!;
      const before = node()!.localTransform;
      editSpatialGraph((graph) =>
        commitNodeTransform(graph, id, { ...before, rotation: [0, 0.4, 0] })
      );
      await ctx.waitFor(() => node()?.localTransform.rotation[1] === 0.4, "the tilt lands");
      if (!await openSettings(ctx)) return;
      const label = ctx.textObject(display(ctx), "Reset rotation and size");
      if (!ctx.expect(label, "the settings have a Reset rotation and size pill")) return;
      await ctx.clickObject(label!, display(ctx));
      await ctx.waitFor(
        () => node()?.localTransform.rotation.every((r) => r === 0),
        "Reset rotation and size squares the window up",
      );
    },
  },
  {
    name: "anchor-head",
    run: async (ctx) => {
      if (!await openSettings(ctx)) return;
      const label = rootDisplayId() === node()?.id ? "Anchored to" : "Group anchored to";
      if (!await press(ctx, label, "Head")) return;
      if (!await ctx.waitFor(() => node()?.originId === "head", "anchoring to Head")) return;
      // The window should ride along when the head turns.
      const before = worldOf(display(ctx)).position;
      turnHead(ctx, 0.6);
      try {
        let moved = 0;
        await ctx.waitFor(
          () => (moved = worldOf(display(ctx)).position.distanceTo(before)) > 0.2,
          "a head-anchored window follows the head",
          1000,
        );
        ctx.note(`head turn moved the window ${moved.toFixed(3)} m`);
      } finally {
        turnHead(ctx, 0);
        await ctx.settle();
      }
      if (!await openSettings(ctx)) return;
      if (!await press(ctx, label, "World")) return;
      await ctx.waitFor(() => (node()?.originId ?? "scene") !== "head", "and back to World");
    },
  },
];
