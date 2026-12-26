/**
 * HUD Messages playtest (`mods/hud-messages/`): the mod starts, notices from the log and from
 * `hudMessages.ts` slide in, stack and leave, developer toasts move to it while others stay on the
 * wrist, text in the world follows its position, and turning the mod off undoes all of it.
 *
 * Run with `deno task playtest hud-messages`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";
import { getPetplayLogger, logNotice } from "../../classes/logging.ts";
import {
  hideHudMessage,
  hideSpatialMessage,
  showHudMessage,
  showSpatialMessage,
} from "../../classes/hudMessages.ts";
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
      ctx.expect(!getSetting("disabledMods").includes("hud-messages"), "the mod ships turned on");
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 1, "the mod mounts its HUD");
    },
  },
  {
    name: "off",
    run: async (ctx) => {
      setSetting("disabledMods", [...getSetting("disabledMods"), "hud-messages"]);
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
      setSetting("disabledMods", getSetting("disabledMods").filter((id) => id !== "hud-messages"));
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 1, "the mod mounts its HUD");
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
      if (!await openSettingsWindow(ctx, "Mods/HUD Messages/Messages", "Try It")) return;
      if (!await settingsControl(ctx, "Try It", "HINT")) return;
      await ctx.waitFor(() => onHud(ctx, "This is a hint"), "a sample from the settings page shows");
    },
  },
  {
    name: "settings-position",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods/HUD Messages/Position", "Sideways")) return;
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
      if (!await openSettingsWindow(ctx, "Mods/HUD Messages/Log", "This Channel")) return;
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
      setSetting("disabledMods", [...getSetting("disabledMods"), "hud-messages"]);
      await ctx.waitFor(() => marked(ctx, "hudMessages").length === 0, "its HUD goes");
      ctx.expect(!await showHudMessage({ text: "nobody" }), "and nothing takes messages");
    },
  },
];
