/** Local scene-adapter proof using the real synthetic-pointer smoke path in an isolated server. */
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import type { DisplaySnapshot } from "../../classes/sharedScene/displayDelegate.ts";
import { steps as smoke } from "./smoke.ts";
import type { PlaytestStep } from "../../utils/playtest.ts";
import { getWorkspaceLayoutSnapshot } from "../../classes/environment/workspaceLayoutStore.ts";

/**
 * The delegate path takes the first display showing a local monitor output. Without outputs (CI,
 * or a shell outside the desktop session, where kscreen-doctor lists none) there is nothing for it
 * to take, so the script says so and skips instead of failing.
 */
const SKIP = "SKIPPED: this host lists no monitor outputs for a display to delegate";
export const steps: PlaytestStep[] = [
  smoke[0],
  {
    name: "display-has-hosted-delegate",
    run: async (ctx) => {
      if (getWorkspaceLayoutSnapshot().outputs.length === 0) {
        ctx.memo.sharedSceneSkipped = true;
        ctx.note(SKIP);
        return;
      }
      await ctx.waitFor(() => {
        let found = false;
        ctx.scene().traverse((object) => {
          if (object.userData.sharedSceneDelegate) found = true;
        });
        return found;
      }, "one local display is using a hosted display delegate");
    },
  },
  ...smoke.slice(1),
  {
    name: "accepted-pose-matches-display",
    run: async (ctx) => {
      if (ctx.memo.sharedSceneSkipped) {
        ctx.note(SKIP);
        return;
      }
      let target: import("three/webgpu").Object3D | null = null;
      ctx.scene().traverse((object) => {
        if (object.userData.sharedSceneDelegate) target = object;
      });
      if (!target) throw new Error("Delegate-backed display disappeared");
      const object = target as import("three/webgpu").Object3D;
      const snapshot = await PostMan.PostMessage({
        target: object.userData.sharedSceneDelegate as ActorId,
        type: "DESCRIBE",
        payload: null,
      }, true) as DisplaySnapshot;
      ctx.expect(snapshot.grab === null, "release has reached the authoritative delegate");
      ctx.expect(
        object.position.toArray().every((value, i) =>
          Math.abs(value - snapshot.pose.position[i]) < 1e-5
        ),
        "rendered position matches accepted placement",
      );
      ctx.expect(
        object.scale.toArray().every((value, i) => Math.abs(value - snapshot.pose.scale[i]) < 1e-5),
        "rendered size matches accepted placement",
      );
    },
  },
];
