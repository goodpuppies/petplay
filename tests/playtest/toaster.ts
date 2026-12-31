/**
 * Toaster playtest (`mods/system/toaster/`): the mod starts, notices from the log and from
 * `toaster.ts` slide in, stack and leave, developer toasts move to it while others stay on the
 * wrist, text in the world follows its position, and turning the mod off undoes all of it.
 *
 * Run with `deno task playtest toaster`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { toFileUrl } from "@std/path";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";
import { getPetplayLogger, logNotice } from "../../classes/logging.ts";
import {
  hideHudMessage,
  hideSpatialMessage,
  showHudMessage,
  showSpatialMessage,
} from "../../classes/toaster.ts";
import { resolvePetplayRenderProps } from "../../classes/renderProps.ts";
import { startAudioRecording, stopAudioRecording } from "../../classes/environment/audioRecording.ts";
import { encodeWav } from "../../classes/environment/raylibAudioContext.ts";
import { decodeWav } from "../../mods/system/toaster/wav.ts";
import { pushToast, toastQueue } from "../../classes/environment/toastStore.ts";
import { closeSettingsWindow, openSettingsWindow, settingsControl, settingsSlide } from "./lib/steps.ts";

function marked(ctx: PlaytestContext, mark: "hudMessages" | "spatialMessages"): THREE.Object3D[] {
  const found: THREE.Object3D[] = [];
  ctx.scene().traverse((object) => {
    if (object.userData?.[mark]) found.push(object as unknown as THREE.Object3D);
  });
  return found;
}

function text(ctx: PlaytestContext, mark: "hudMessages" | "spatialMessages", value: string) {
  for (const root of marked(ctx, mark)) {
    const object = ctx.textObject(root, value);
    if (object) return object as unknown as THREE.Object3D;
  }
  return null;
}

const onHud = (ctx: PlaytestContext, value: string) => text(ctx, "hudMessages", value);
const inWorld = (ctx: PlaytestContext, value: string) => text(ctx, "spatialMessages", value);

/** Where an object is in the head's own axes: x right, y up, -z ahead. */
function inHead(ctx: PlaytestContext, object: THREE.Object3D): THREE.Vector3 {
  const head = marked(ctx, "hudMessages")[0]!;
  return head.worldToLocal(object.getWorldPosition(new THREE.Vector3()));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const steps: PlaytestStep[] = [
  {
    name: "on-by-default",
    run: async (ctx) => {
      ctx.expect(!getSetting("disabledMods").includes("toaster"), "the mod ships turned on");
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 1, "the mod mounts its HUD");
    },
  },
  {
    name: "off",
    run: async (ctx) => {
      setSetting("disabledMods", [...getSetting("disabledMods"), "toaster"]);
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 0, "turned off, its HUD goes");
      ctx.expect(!await showHudMessage({ text: "nobody" }), "and then nothing takes a message");
      const toast = pushToast({ title: "Hot reload", hud: {} });
      ctx.expect(toastQueue.visible().some((t) => t.id === toast.id), "a dev toast is on the wrist");
      toastQueue.dismiss(toast.id);
    },
  },
  {
    name: "turn-on",
    run: async (ctx) => {
      startAudioRecording();
      setSetting("disabledMods", getSetting("disabledMods").filter((id) => id !== "toaster"));
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 1, "the mod mounts its HUD");
      await ctx.waitFor(() => onHud(ctx, "Toaster loaded"), "its first notice says so");
      await sleep(400);
      const pop = decodeWav(
        await Deno.readFile(new URL("../../mods/system/toaster/sounds/toaster.wav", import.meta.url)),
      );
      const played = stopAudioRecording().map((sound) => sound.samples.length);
      ctx.expect(played.includes(pop.length), "with the toaster's pop");
    },
  },
  {
    name: "notices",
    run: async (ctx) => {
      await showHudMessage({ text: "Undone Prop", kind: "undo", seconds: 30 });
      await showHudMessage({ text: "🤝 Ellie connected", seconds: 30 });
      await showHudMessage({ text: "Cleaned up everything", kind: "cleanup", seconds: 30 });
      await showHudMessage({ id: "load", text: "Connecting to Ellie", progress: 0.6 });
      logNotice(["webxr", "perf"], "Low performance: {fps} of {nominal} fps", { fps: 41, nominal: 90 }, {
        kind: "error",
        seconds: 30,
      });
      getPetplayLogger(["webxr"]).warning(
        "a warning from the log that is long enough that it has to wrap onto a second line of text",
      );
      getPetplayLogger(["webxr"]).info("too unimportant");
      await ctx.waitFor(
        () => onHud(ctx, "Low performance: 41 of 90 fps"),
        "a notice in the log reaches the HUD",
      );
      await sleep(1500);
      ctx.expect(onHud(ctx, "Undone Prop"), "messages sent directly are there");
      const order = resolvePetplayRenderProps(onHud(ctx, "Undone Prop") as never)?.sortOrder ?? 0;
      ctx.expect(order > 3, "they are drawn over windows, hands and the cursor");
      ctx.expect(!onHud(ctx, "[webxr] too unimportant"), "an info line is not");
      ctx.expect(onHud(ctx, "The VR scene had a hiccup"), "a warning says which part it is about");
      const first = inHead(ctx, onHud(ctx, "Undone Prop")!);
      const third = inHead(ctx, onHud(ctx, "Cleaned up everything")!);
      ctx.note(`first at ${first.toArray().map((v) => v.toFixed(2)).join(", ")}`);
      ctx.expect(first.x > 0.1 && first.y < -0.1 && first.z < -0.5, "they are low on the right");
      ctx.expect(third.y > first.y + 0.05, "and stack upwards");
    },
  },
  {
    name: "leave",
    run: async (ctx) => {
      await hideHudMessage("load");
      await ctx.waitFor(() => !onHud(ctx, "Connecting to Ellie"), "a hidden message leaves");
      await showHudMessage({ text: "brief", seconds: 1 });
      await ctx.waitFor(() => onHud(ctx, "brief"), "a brief message shows");
      await showHudMessage({ text: "brief", seconds: 1 });
      await ctx.waitFor(() => onHud(ctx, "brief (x2)"), "saying it again counts it");
      await ctx.waitFor(() => !onHud(ctx, "brief (x2)"), "and its time runs out");
    },
  },
  {
    name: "dev-toasts",
    run: async (ctx) => {
      const before = toastQueue.visible().length + toastQueue.pending();
      pushToast({ title: "Hot reload", content: "hud.tsx: patched webxr", hud: { icon: "🔥" } });
      await ctx.waitFor(
        () => onHud(ctx, "Hot reload: hud.tsx: patched webxr"),
        "a dev toast goes to the HUD",
      );
      ctx.expect(
        toastQueue.visible().length + toastQueue.pending() === before,
        "and not to the wrist",
      );
      const toast = pushToast({ title: "For you" });
      ctx.expect(toast.id !== 0 && !onHud(ctx, "For you"), "another toast still does");
      toastQueue.dismiss(toast.id);
    },
  },
  {
    name: "own-sounds",
    run: async (ctx) => {
      const dir = await Deno.makeTempDir();
      // Told apart by their lengths.
      const write = async (name: string, samples: number) => {
        await Deno.writeFile(`${dir}/${name}`, encodeWav(new Float32Array(samples).fill(0.1)));
        return toFileUrl(`${dir}/${name}`).href;
      };
      const hud = await write("hud.wav", 1111);
      const log = await write("log.wav", 2222);
      const world = await write("world.wav", 3333);
      // Further apart than what counts as together, also from the last step.
      await sleep(300);
      startAudioRecording();
      try {
        await showHudMessage({ text: "own sound", sound: hud, seconds: 1 });
        await sleep(300);
        logNotice(["mods", "tea"], "own sound from the log", {}, { sound: log, seconds: 1 });
        await ctx.waitFor(() => onHud(ctx, "own sound from the log"), "the notice from the log shows");
        await sleep(300);
        await showHudMessage({ text: "sound is gone", sound: `${hud}.gone`, seconds: 1 });
        await showSpatialMessage({ id: "ding", text: "ding", position: [0, 1.4, -1.2], sound: world });
        await sleep(500);
      } finally {
        const played = stopAudioRecording().map((sound) => sound.samples.length);
        ctx.note(`played sounds of ${played.join(", ")} samples`);
        for (const [length, where] of [[1111, "HUD"], [2222, "log"], [3333, "world"]] as const) {
          ctx.expect(played.includes(length), `a sound file plays from the ${where}`);
        }
        ctx.expect(played.length === 4, "a missing one gives the kind's sound");
        await hideSpatialMessage("ding");
        await Deno.remove(dir, { recursive: true });
      }
    },
  },
  {
    name: "world",
    run: async (ctx) => {
      const at = { group: "ellie", position: [-0.25, 1.65, -1.2] as const };
      await showSpatialMessage({ ...at, id: "name", style: "nameplate", text: "Ellie", color: "#ffd24a" });
      await showSpatialMessage({ ...at, id: "one", style: "chat", text: "hey, can you see this?" });
      await showSpatialMessage({ ...at, id: "two", style: "chat", text: "it is above my head", sound: true });
      await showSpatialMessage({ id: "lone", text: "Spawned here", position: [0.3, 1.4, -1.2], kind: "hint" });
      if (!await ctx.waitFor(() => inWorld(ctx, "it is above my head"), "chat shows in the world")) return;
      await sleep(300);
      const y = (value: string) => inWorld(ctx, value)!.getWorldPosition(new THREE.Vector3()).y;
      ctx.expect(
        y("Ellie") < y("it is above my head") &&
          y("it is above my head") < y("hey, can you see this?"),
        "the nameplate is lowest, then the newest line",
      );
      ctx.expect(marked(ctx, "spatialMessages").length === 2, "one group each");
    },
  },
  {
    name: "world-moves",
    run: async (ctx) => {
      await showSpatialMessage({ id: "lone", text: "Spawned here", position: [0.6, 1.4, -1.2], kind: "hint" });
      await ctx.waitFor(() => {
        const object = inWorld(ctx, "Spawned here");
        const group = marked(ctx, "spatialMessages").find((g) => ctx.textObject(g, "Spawned here"));
        return object && group && Math.abs(group.position.x - 0.6) < 0.01;
      }, "sending a new position moves it");
      for (const id of ["name", "one", "two", "lone"]) await hideSpatialMessage(id);
      await ctx.waitFor(() => marked(ctx, "spatialMessages").length === 0, "hiding them removes them");
    },
  },
  {
    name: "settings",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods/Toaster/Messages", "Try It")) return;
      if (!await settingsControl(ctx, "Try It", "HINT")) return;
      await ctx.waitFor(() => onHud(ctx, "This is a hint"), "a sample from the settings page shows");
      if (!await settingsControl(ctx, "Try It", "TOAST")) return;
      await ctx.waitFor(() => onHud(ctx, "Toaster loaded"), "so does the toaster's own notice");
    },
  },
  {
    name: "settings-position",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods/Toaster/Position", "Sideways")) return;
      if (!await settingsControl(ctx, "Corner", "Top R")) return;
      // The stack itself: the sample is behind whatever else is up.
      const degreesUp = () => {
        const at = marked(ctx, "hudMessages")[0]!.children[0]!.position;
        return Math.asin(at.y / at.length()) * 180 / Math.PI;
      };
      await ctx.waitFor(() => onHud(ctx, "Messages show up here"), "a sample shows");
      await ctx.waitFor(() => Math.abs(degreesUp() - 8) < 0.5, "the stack is in the top corner");
      if (!await settingsSlide(ctx, "Height", 1)) return;
      await ctx.waitFor(() => degreesUp() > 29, "it moves up with the slider");
      await settingsControl(ctx, "Try It", "RESET");
      await ctx.waitFor(() => Math.abs(degreesUp() - 8) < 0.5, "reset brings it back");
      await settingsControl(ctx, "Corner", "Low R");
      await ctx.waitFor(() => Math.abs(degreesUp() + 17) < 0.5, "the low corners have their own height");
    },
  },
  {
    name: "settings-log",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods/Toaster/Log", "This Channel")) return;
      if (!await settingsControl(ctx, "Show From", "Info")) return;
      await sleep(600);
      getPetplayLogger(["webxr"]).info("now it matters");
      await ctx.waitFor(() => onHud(ctx, "[webxr] now it matters"), "a lower level shows info lines");
      await settingsControl(ctx, "Show From", "Notice");
      await sleep(600);
    },
  },
  {
    name: "turn-off",
    run: async (ctx) => {
      await closeSettingsWindow(ctx);
      setSetting("disabledMods", [...getSetting("disabledMods"), "toaster"]);
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 0, "its HUD goes");
      ctx.expect(!await showHudMessage({ text: "nobody" }), "and nothing takes messages");
    },
  },
];
