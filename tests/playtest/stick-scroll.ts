/**
 * The thumbstick scrolls the display its laser points at, also when the display's picture appeared
 * with no layout change after it (picking a source; after a `webxr` reload, screens or fonts that
 * load late).
 *
 * Run with `deno task playtest stick-scroll`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import {
  assignWorkspaceLayoutOutput,
  getWorkspaceLayoutSnapshot,
} from "../../classes/environment/workspaceLayoutStore.ts";
import { aim, display, rootDisplayId, showWindows, worldOf } from "./lib/steps.ts";

const SCREEN_ID = "remote:test-screen";

function screen(ctx: PlaytestContext): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  display(ctx).traverse((object) => {
    if (object.userData?.displayInstanceRayHitSurface === true) found ??= object;
  });
  return found;
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "scrolls-a-screen-just-picked",
    run: async (ctx) => {
      await PostMan.create("./fixtures/screenSource.ts", import.meta.url);
      const listed = await ctx.waitFor(
        () => getWorkspaceLayoutSnapshot().outputs.some((o) => o.id === SCREEN_ID),
        "the test screen can be picked",
        8000,
      );
      if (!listed) return;
      // With no other screens to show, the display takes it by itself. Assigning it again would be
      // another layout change, which this is to do without.
      const assigned = () =>
        getWorkspaceLayoutSnapshot().displays.find((d) => d.id === rootDisplayId())?.outputId;
      await ctx.settle();
      if (assigned() !== SCREEN_ID) assignWorkspaceLayoutOutput(rootDisplayId()!, SCREEN_ID);
      if (!await ctx.waitFor(() => screen(ctx), "the display shows the test screen")) return;
      await ctx.settle();

      let scrolled = 0;
      const spy = (event: { kind: string; deltaY?: number }) => {
        if (event.kind === "wheel") scrolled += event.deltaY ?? 0;
      };
      /** Set again on every frame waited: a render of the display puts its own back. */
      const sum = () => {
        let node: THREE.Object3D | null = screen(ctx);
        while (node && node.userData.spatialKind !== "display") node = node.parent;
        if (node) node.userData.onDisplayMouse = spy;
        return scrolled;
      };
      const { position, quaternion } = worldOf(screen(ctx)!);
      const front = new THREE.Vector3(0, 0, 0.6).applyQuaternion(quaternion).add(position);
      for (const hand of ["left", "right"] as const) {
        aim(ctx, hand, front, position);
        await ctx.settle();
        const input = ctx.t.input[hand];
        try {
          scrolled = 0;
          input.joystickY = -1;
          await ctx.waitFor(() => sum() > 0, `the ${hand} stick scrolls down`);
          input.joystickY = 0;
          await ctx.settle();
          scrolled = 0;
          input.joystickY = 1;
          await ctx.waitFor(() => sum() < 0, `the ${hand} stick scrolls up`);
        } finally {
          input.joystickY = 0;
        }
      }
    },
  },
];
