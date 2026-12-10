/**
 * Mods playtest (`markdown/petplay-modloader/README.md`):
 *
 * - the built-in VRChat mod (`mods/vrc/`) adds its settings pages through the shell, and
 *   Settings → Mods turns it off and on again, taking its pages with it;
 * - a fixture mod (`fixtures/mods/probe/`) loaded through the mod manager uses each part of the
 *   mod handle (code in `webxr`, an actor of its own, a settings page), and unloading it undoes
 *   all three.
 *
 * Run with `deno task playtest mods`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting } from "../../classes/settings.ts";
import { PostMan } from "../../submodules/stageforge/mod.ts";
import { modManagerTarget } from "../../classes/mods/webxrModShell.ts";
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

export const steps: PlaytestStep[] = [
  {
    name: "vrchat-mod-loaded",
    run: async (ctx) => {
      if (!await openSettingsWindow(ctx, "OSC", "OSCQuery Driver")) return;
      ctx.expect(sidebarHas(ctx, "Camera"), "the VRChat mod adds Camera to the sidebar");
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
    },
  },
  {
    name: "turn-on",
    run: async (ctx) => {
      if (!await settingsControl(ctx, "VRChat", "ON")) return;
      await ctx.waitFor(() => sidebarHas(ctx, "OSC"), "ON brings OSC back");
      ctx.expect(sidebarHas(ctx, "Camera"), "and Camera");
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
      const host = await ask<{ actors: string[] }>(running.probe.host, "STATUS");
      probeActor = host.actors[0] ?? null;
      ctx.expect(probeActor && await alive(probeActor), "its own actor answers");
      await ctx.waitFor(() => sidebarHas(ctx, "Probe"), "its settings page is in the sidebar");
    },
  },
  {
    name: "probe-unload",
    run: async (ctx) => {
      const manager = modManagerTarget();
      if (!ctx.expect(manager, "the mod manager is known")) return;
      const running = await ask<Record<string, unknown>>(manager!, "UNLOADMOD", { id: "probe" });
      ctx.expect(running.probe == null, "UNLOADMOD stops the probe mod");
      ctx.expect(probeCount() === 0, "its code in webxr ran its cleanup");
      ctx.expect(probeActor && !await alive(probeActor), "its actor no longer answers");
      await ctx.waitFor(() => !sidebarHas(ctx, "Probe"), "its page left the sidebar");
      ctx.expect(sidebarHas(ctx, "OSC"), "and the VRChat mod's pages are still there");
      await closeSettingsWindow(ctx);
    },
  },
];
