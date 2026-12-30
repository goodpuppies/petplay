/**
 * The Instance button as VR runs it (`mods/system/vrc/instanceMenu.tsx`): the wrist menu is in the `chromeUi`
 * actor and the panel in `webxr`. One press opens the panel, it stays open and can be pressed.
 * Run with `deno task playtest instance-menu-split`.
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { onModMessage } from "../../classes/mods/modMessages.ts";
import { ICON_CODEPOINTS } from "../../classes/environment/ui/icons.tsx";
import { type Split, useSplit } from "./lib/split.ts";
import { laserClick } from "./lib/steps.ts";

let presses = 0;
const isOpen = async (split: Split) =>
  (await split.texts()).some((t) => t.text === "Nothing is shared");

async function pressInstanceMenu(ctx: PlaytestContext, split: Split): Promise<boolean> {
  const glyph = String.fromCodePoint(ICON_CODEPOINTS.group);
  const find = async () => (await split.texts("chrome:")).find((t) => t.text === glyph);
  if (!await ctx.waitFor(find, "the wrist has an Instance button", 15_000)) return false;
  const surface = (await split.surface("chrome:"))!;
  const at = (await find())!.at;
  await laserClick(ctx, at, "left", surface.normal.clone().multiplyScalar(0.4).add(at));
  return true;
}

export const steps: PlaytestStep[] = [
  {
    name: "one-press-opens",
    run: async (ctx) => {
      // While webxr still has the menu to aim by; the hand then stays there.
      await ctx.t.faceWristMenu();
      const split = await useSplit(ctx);
      if (!split) return;
      onModMessage("vrc-instance-menu", () => {
        presses++;
        return false;
      });
      if (!await pressInstanceMenu(ctx, split)) return;
      await ctx.waitFor(() => isOpen(split), "the renderer gets the panel");
      await ctx.sleep(1000);
      ctx.expect(presses === 1, `one press is one message (${presses})`);
      ctx.expect(await isOpen(split), "and it stays open");
    },
  },
  {
    name: "another-press-closes",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split) return;
      if (!await pressInstanceMenu(ctx, split)) return;
      await ctx.waitFor(async () => !await isOpen(split), "the button closes it");
      ctx.expect(presses === 2, `with one message (${presses})`);
      if (!await pressInstanceMenu(ctx, split)) return;
      await ctx.waitFor(() => isOpen(split), "and opens it again");
    },
  },
];
