/**
 * Picking what a display shows: the menu's name opens the cards over the display, a card changes
 * what it shows, and the name or the settings button closes them again.
 *
 * Run with `deno task playtest source-picker`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import { type ActorId, PostMan, resolveActorId } from "../../submodules/stageforge/mod.ts";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import {
  getSpatialGraph,
  getWorkspaceLayoutSnapshot,
} from "../../classes/environment/workspaceLayoutStore.ts";
import { ICON_CODEPOINTS, type IconName } from "../../classes/environment/ui/icons.tsx";
import {
  display,
  openSettings,
  rootDisplayId,
  select,
  showWindows,
  toolbarButton,
} from "./lib/steps.ts";

const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
  PostMan.PostMessage({ target, type, payload }, true) as Promise<T>;
let source: ActorId;

const node = () =>
  getSpatialGraph()!.nodes[rootDisplayId()!] as { workspaceOutputId?: string | null };

function picker(ctx: PlaytestContext): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  display(ctx).traverse((object) => {
    if (object.userData?.displaySourcePicker === true) found ??= object;
  });
  return found;
}

const icon = (ctx: PlaytestContext, root: THREE.Object3D, name: IconName) =>
  ctx.textObject(root, String.fromCodePoint(ICON_CODEPOINTS[name]));

async function open(ctx: PlaytestContext): Promise<boolean> {
  const bar = await select(ctx);
  if (bar == null) return false;
  const arrow = icon(ctx, bar, "arrow_downward");
  if (!ctx.expect(arrow, "the menu's name is a button")) return false;
  await ctx.clickObject(arrow!, bar);
  return await ctx.waitFor(() => picker(ctx), "pressing it opens the picker on the display");
}

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "name-opens-and-closes",
    run: async (ctx) => {
      if (!await open(ctx)) return;
      const bar = (await select(ctx))!;
      const arrow = icon(ctx, bar, "arrow_upward");
      if (!ctx.expect(arrow, "the arrow turns while it is open")) return;
      await ctx.clickObject(arrow!, bar);
      await ctx.waitFor(() => picker(ctx) == null, "pressing the name again closes it");
    },
  },
  {
    name: "settings-close-it",
    run: async (ctx) => {
      if (!await open(ctx)) return;
      if (!await openSettings(ctx)) return;
      ctx.expect(picker(ctx) == null, "opening the settings closes the picker");
      await toolbarButton(ctx, "settings");
      await ctx.waitFor(() => ctx.textObject(display(ctx), "Opacity") == null, "settings close");
    },
  },
  {
    name: "windows-are-listed",
    run: async (ctx) => {
      source = resolveActorId(
        await PostMan.create("./fixtures/windowSource.ts", import.meta.url),
      );
      const windows = await PostMan.create("../../petplay/localWindows.ts", import.meta.url);
      await call(resolveActorId(windows), "SETUP", { source, input: source });
      await ctx.waitFor(
        () => getWorkspaceLayoutSnapshot().outputs.some((o) => o.id === "window:test-0"),
        "this machine's windows can be picked",
        8000,
      );
    },
  },
  {
    name: "cards-get-pictures",
    run: async (ctx) => {
      if (!await open(ctx)) return;
      const cards = () => {
        const textures = new Set<string>();
        picker(ctx)?.traverse((object) => {
          const image = object.userData?.raythreeUiImage as { texture?: string } | undefined;
          if (image?.texture?.startsWith("file:")) textures.add(image.texture);
        });
        return textures.size;
      };
      await ctx.waitFor(() => cards() >= 5, "the cards that show get their pictures");
      ctx.expect(
        ctx.textObject(picker(ctx)!, "#general"),
        "a window's title is on its card",
      );
      const taken = async () => (await call<{ snapshots: number }>(source, "__HEALTH__")).snapshots;
      await ctx.sleep(300);
      const before = await taken();
      await ctx.sleep(700);
      ctx.expect(await taken() === before, "no more are taken while it stays open");
      const bar = (await select(ctx))!;
      await ctx.clickObject(icon(ctx, bar, "arrow_upward")!, bar);
      await ctx.waitFor(() => picker(ctx) == null, "the picker closes");
    },
  },
  {
    name: "a-window-can-be-picked",
    run: async (ctx) => {
      if (!await open(ctx)) return;
      const card = ctx.textObject(picker(ctx)!, "#general");
      if (!ctx.expect(card, "the window has a card")) return;
      await ctx.clickObject(card!, display(ctx));
      await ctx.waitFor(
        () => node().workspaceOutputId === "window:test-2",
        "pressing its card shows it",
      );
    },
  },
  {
    name: "a-card-changes-what-it-shows",
    run: async (ctx) => {
      const target = getWorkspaceLayoutSnapshot().outputs.find((output) =>
        !output.id.includes(":") && output.id !== node().workspaceOutputId
      );
      if (target == null) {
        ctx.note("SKIPPED: this host lists no second monitor to pick");
        return;
      }
      if (!await open(ctx)) return;
      const card = ctx.textObject(picker(ctx)!, target.name);
      if (!ctx.expect(card, "the other monitor has a card")) return;
      await ctx.clickObject(card!, display(ctx));
      await ctx.waitFor(
        () => node().workspaceOutputId === target.id,
        "pressing its card shows it",
      );
      await ctx.waitFor(() => picker(ctx) == null, "and closes the picker");
    },
  },
];
