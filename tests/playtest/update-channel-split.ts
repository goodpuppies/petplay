/**
 * The update channel picker as VR runs it, with Settings in the `settingsUi` actor: the listing
 * shows when it arrives though nothing points at the window, and the thumbstick scrolls the list.
 * Run with `deno task playtest update-channel-split`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { setSettingsWindowOpen } from "../../classes/environment/settingsWindowStore.ts";
import { type Split, useSplit } from "./lib/split.ts";
import { aim, laserClick } from "./lib/steps.ts";

async function find(split: Split, text: string) {
  return (await split.texts("settings:")).find((t) => t.text === text);
}

async function press(ctx: PlaytestContext, split: Split, text: string) {
  if (!await ctx.waitFor(() => find(split, text), `${text} shows`, 5000)) return false;
  // A page that just opened is still being laid out.
  let at = (await find(split, text))!.at;
  for (let still = 0; still < 5;) {
    await ctx.frames(2);
    const next = (await find(split, text))?.at ?? at;
    still = next.distanceTo(at) < 1e-4 ? still + 1 : 0;
    at = next;
  }
  const surface = (await split.surface("settings:"))!;
  await laserClick(ctx, at, "right", surface.normal.clone().multiplyScalar(0.6).add(at));
  return true;
}

export const steps: PlaytestStep[] = [
  {
    name: "list",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !ctx.expect(split.settings, "settingsUi started")) return;
      await split.ask(split.settings!, "MODLOAD", {
        owner: "fake-github",
        host: split.webxr,
        url: new URL("./fixtures/slowGithub.ts", import.meta.url).href,
      });
      setSettingsWindowOpen(true);
      if (!await press(ctx, split, "Install")) return;
      if (!await press(ctx, split, "Update Channel")) return;
      aim(ctx, "right", new THREE.Vector3(0, 1.5, 0), new THREE.Vector3(0, 1.5, 5));
      if (!await ctx.waitFor(() => find(split, "Loading channels"), "it says it is loading")) {
        return;
      }
      ctx.expect(split.focus("right") == null, "nothing points at the window");
      await ctx.waitFor(() => find(split, "voice-typing"), "the channels show by themselves", 8000);
    },
  },
  {
    name: "scroll",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      const line = split && await find(split, "voice-typing");
      if (!ctx.expect(line, "a line to point at")) return;
      aim(ctx, "right", new THREE.Vector3(0, 1.5, 0), line!.at);
      await ctx.settle();
      ctx.t.input.right.joystickY = -1;
      await ctx.waitFor(() => find(split!, "topic-30"), "the thumbstick scrolls to the last", 8000);
      ctx.t.input.right.joystickY = 0;
      setSettingsWindowOpen(false);
    },
  },
];
