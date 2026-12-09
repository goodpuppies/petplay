/**
 * Wrist fade in the split UI, as VR runs it: with Tilt Hide Angle set, turning the wrist menu away
 * from the eyes fades it out of the scene `chromeUi` sends the renderer, and turning it back
 * brings it back.
 *
 * Run with `deno task playtest wrist-fade`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestStep } from "../../utils/playtest.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";
import { showWindows } from "./lib/steps.ts";
import { useSplit } from "./lib/split.ts";

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "fades-when-turned-away",
    run: async (ctx) => {
      const before = getSetting("wristMenuHideAngle");
      try {
        setSetting("wristMenuHideAngle", 15);
        await ctx.t.faceWristMenu();
        const split = await useSplit(ctx);
        if (!split) return;
        // What the renderer draws: the menu's UI surfaces (native panels), not just its text.
        const shown = async () => {
          const surfaces = (await split.surfaces()).filter((s) => s.id.startsWith("chrome:"));
          ctx.note(
            `chrome surfaces ${surfaces.length}, texts ${(await split.texts("chrome:")).length}`,
          );
          return surfaces.length;
        };
        if (
          !await ctx.waitFor(async () => await shown() > 0, "the wrist menu shows facing the eyes")
        ) {
          return;
        }
        const facing = {
          position: [...ctx.t.input.right.position] as [number, number, number],
          quaternion: [...ctx.t.input.right.quaternion] as [number, number, number, number],
        };
        // Turn the hand half around: the menu faces away from the head.
        const turned = new THREE.Quaternion(...facing.quaternion).premultiply(
          new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI),
        );
        ctx.t.input.right.quaternion = [turned.x, turned.y, turned.z, turned.w];
        await ctx.waitFor(
          async () => await shown() === 0,
          "turned away, the wrist menu fades out",
          3000,
        );
        ctx.t.input.right.quaternion = facing.quaternion;
        await ctx.waitFor(async () => await shown() > 0, "turned back, it shows again", 3000);
      } finally {
        setSetting("wristMenuHideAngle", before);
      }
    },
  },
];
