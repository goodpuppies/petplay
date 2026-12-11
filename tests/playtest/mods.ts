/**
 * Mods playtest (`markdown/petplay-modloader/README.md`):
 *
 * - the built-in VRChat mod (`mods/vrc/`) adds its settings pages through the shell and creates its
 *   OSC link, and Settings → Mods turns it off and on again, taking both with it;
 * - a fixture mod (`fixtures/mods/probe/`) loaded through the mod manager uses each part of the
 *   mod handle (code in `webxr`, a patch on `pushToast`, an actor of its own, a settings page),
 *   and unloading it undoes all of it; a second actor of its throws an uncaught error, and it,
 *   the rest of the mod and PetPlay keep running;
 * - a fixture mod whose actor fails while loading (`fixtures/mods/crasher/`) fails to start
 *   without taking PetPlay down, and the reason reaches the Mods page (`MODSTATES`).
 *
 * Run with `deno task playtest mods`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting } from "../../classes/settings.ts";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { modManagerTarget } from "../../classes/mods/webxrModShell.ts";
import { getModStates } from "../../classes/mods/modStates.ts";
import { pushToast, toastQueue } from "../../classes/environment/toastStore.ts";
import {
  closeSettingsWindow,
  openSettingsWindow,
  settingsControl,
  settingsWindow,
} from "./lib/steps.ts";

const sidebarHas = (ctx: PlaytestContext, label: string) => {
  const window = settingsWindow(ctx);
  return window != null && ctx.textObject(window, label) != null;
};
const probeCount = () => (globalThis as { __modProbe?: number }).__modProbe ?? 0;

async function ask<T>(target: string, type: string, payload: unknown = null): Promise<T> {
  return await PostMan.PostMessage({ target, type, payload }, true) as T;
}

/** Whether `actor` answers within a second. */
async function alive(actor: string): Promise<boolean> {
  const reply = ask<string>(actor, "PING").catch(() => null);
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000));
  return await Promise.race([reply, timeout]) === "pong";
}

let probeActor: string | null = null;
let crashActor: string | null = null;

export const steps: PlaytestStep[] = [
  {
    name: "vrchat-mod-loaded",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "OSC", "OSCQuery Driver")) return;
      ctx.expect(sidebarHas(ctx, "Camera"), "the VRChat mod adds Camera to the sidebar");
      const link = await PostMan.find("vrchatLink");
      ctx.expect(link != null, "and creates its OSC link");
      if (link) {
        // Without SteamVR or desktop control (this test server) it must not open OSC ports.
        const health = await ask<{ details?: { driverRunning?: boolean } }>(link, "HEALTH");
        ctx.expect(health.details?.driverRunning === false, "which waits for SteamVR to listen");
      }
    },
  },
  {
    name: "turn-off",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "Mods", "VRChat")) return;
      if (!await settingsControl(ctx, "VRChat", "OFF")) return;
      await ctx.waitFor(
        () => getSetting("disabledMods").includes("vrc"),
        "OFF writes the mod's id to disabledMods",
      );
      await ctx.waitFor(() => !sidebarHas(ctx, "OSC"), "OSC leaves the sidebar");
      ctx.expect(!sidebarHas(ctx, "Camera"), "and so does Camera");
      ctx.expect(await PostMan.find("vrchatLink") == null, "its OSC link stops");
    },
  },
  {
    name: "turn-on",
    run: async (ctx) => {
      if (!await settingsControl(ctx, "VRChat", "ON")) return;
      await ctx.waitFor(() => sidebarHas(ctx, "OSC"), "ON brings OSC back");
      ctx.expect(sidebarHas(ctx, "Camera"), "and Camera");
      ctx.expect(await PostMan.find("vrchatLink") != null, "and its OSC link");
      ctx.expect(!getSetting("disabledMods").includes("vrc"), "and clears disabledMods");
    },
  },
  {
    name: "probe-load",
    run: async (ctx) => {
      const manager = modManagerTarget();
      if (!ctx.expect(manager, "the mod manager has announced itself to webxr")) return;
      const dir = new URL("./fixtures/mods/probe/", import.meta.url).href;
      const running = await ask<Record<string, { host: string }>>(manager!, "LOADMOD", { dir });
      if (!ctx.expect(running.probe, "LOADMOD starts the probe mod")) return;
      ctx.expect(probeCount() === 1, "its code runs once inside webxr");
      const host = await ask<{ contacts: string[] }>(running.probe.host, "STATUS");
      probeActor = host.contacts.find((id) => id.startsWith("mod_probe@")) ?? null;
      crashActor = host.contacts.find((id) => id.startsWith("mod_probe_crash@")) ?? null;
      ctx.expect(probeActor && await alive(probeActor), "its own actor answers");
      const toast = pushToast({ title: "hooked?" });
      ctx.expect(toast.title === "[probe] hooked?", `its patch on pushToast runs (${toast.title})`);
      toastQueue.dismiss(toast.id);
      await ctx.waitFor(() => sidebarHas(ctx, "Probe"), "its settings page is in the sidebar");
    },
  },
  {
    name: "mod-actor-crash",
    run: async (ctx) => {
      if (!ctx.expect(crashActor, "the probe mod has a second actor")) return;
      await ask(crashActor!, "CRASH");
      await ctx.settle();
      // Stageforge's PostMan logs a started actor's uncaught errors and keeps it running.
      ctx.expect(await alive(crashActor!), "the actor outlives its uncaught error");
      const running = await ask<Record<string, unknown>>(modManagerTarget()!, "STATUS");
      ctx.expect(running.probe, "PetPlay and the probe mod are still running");
      ctx.expect(probeActor && await alive(probeActor), "the mod's other actor still answers");
    },
  },
  {
    name: "mod-start-failure",
    run: async (ctx) => {
      const manager = modManagerTarget()!;
      const dir = new URL("./fixtures/mods/crasher/", import.meta.url).href;
      const running = await ask<Record<string, unknown>>(manager, "LOADMOD", { dir });
      ctx.expect(running.crasher == null, "a mod whose actor fails while loading does not start");
      ctx.expect(running.probe, "and PetPlay, with the probe mod, keeps running");
      await ctx.waitFor(
        () => getModStates().crasher?.error?.startsWith("failed to start") === true,
        "the Mods page hears why it is not running",
      );
      ctx.expect(getModStates().probe?.running === true, "and that the probe mod runs");
      await ask(manager, "UNLOADMOD", { id: "crasher" });
      await ctx.waitFor(() => getModStates().crasher == null, "unloading it clears the failure");
    },
  },
  {
    name: "probe-unload",
    run: async (ctx) => {
      const manager = modManagerTarget();
      if (!ctx.expect(manager, "the mod manager is known")) return;
      const running = await ask<Record<string, unknown>>(manager!, "UNLOADMOD", { id: "probe" });
      ctx.expect(running.probe == null, "UNLOADMOD stops the probe mod");
      // webxr cleans up when the mod's host leaves its addressbook, a message after the stop.
      await ctx.waitFor(() => probeCount() === 0, "its code in webxr ran its cleanup");
      const toast = pushToast({ title: "hooked?" });
      ctx.expect(toast.title === "hooked?", `its patch is gone (${toast.title})`);
      toastQueue.dismiss(toast.id);
      ctx.expect(probeActor && !await alive(probeActor), "its actor no longer answers");
      await ctx.waitFor(() => !sidebarHas(ctx, "Probe"), "its page left the sidebar");
      ctx.expect(sidebarHas(ctx, "OSC"), "and the VRChat mod's pages are still there");
      await closeSettingsWindow(ctx);
    },
  },
];
