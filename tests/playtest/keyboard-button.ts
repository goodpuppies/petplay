/**
 * Mods' buttons on the VR keyboard (`mod.shell.addKeyboardButton`): pressed with the laser, showing
 * what they are told to, and typing text through the keyboard's own route.
 *
 * Run with `deno task playtest keyboard-button`.
 */
import type { PlaytestStep } from "../../utils/playtest.ts";
import { captureKeyboard } from "../../classes/environment/keyboard/keyboardFocus.ts";
import type { KeyboardLogicEvent } from "../../classes/environment/keyboard/types.ts";
import { keyboardButtons } from "../../classes/mods/contributions.ts";
import { pressEnter, typeText } from "../../classes/typeText.ts";
import { showWindows } from "./lib/steps.ts";

const ID = "playtest-button";

export const steps: PlaytestStep[] = [
  showWindows,
  {
    name: "press-and-release",
    run: async (ctx) => {
      const presses: boolean[] = [];
      const button = {
        id: ID,
        icon: "add" as const,
        tooltip: "Playtest",
        onPress: (pressed: boolean) => void presses.push(pressed),
      };
      const remove = keyboardButtons.set(button);
      try {
        const keyboard = ctx.nodeObject("keyboard")!;
        const find = (text: string) => ctx.textObject(keyboard, text);
        await ctx.waitFor(() => find("Playtest") != null, "the button is on the keyboard");
        await ctx.settle();
        await ctx.clickObject(find("Playtest")!, keyboard);
        await ctx.frames(3);
        ctx.expect(
          presses.join() === "true,false",
          `one press and one release (got ${presses.join()})`,
        );
        keyboardButtons.set({ ...button, label: "Half way", fill: 0.5, active: true });
        await ctx.waitFor(() => find("Half way") != null, "its label takes the tooltip's place");
      } finally {
        const entry = keyboardButtons.get().find((b) => b.id === ID);
        if (entry) keyboardButtons.set(entry)();
        remove();
      }
      await ctx.frames(5);
      ctx.expect(
        !ctx.textObject(ctx.nodeObject("keyboard")!, "Half way"),
        "it leaves the keyboard when it is removed",
      );
    },
  },
  {
    name: "type-text",
    run: async (ctx) => {
      const events: KeyboardLogicEvent[] = [];
      const release = captureKeyboard((event) => events.push(event), () => {});
      try {
        ctx.expect(await typeText("Hyvää päivää\n日本"), "the text was taken");
        ctx.expect(await pressEnter(), "Enter was taken");
      } finally {
        release();
      }
      ctx.expect(
        events.length === 2 && events[0]!.kind === "text" &&
          events[0].text === "Hyvää päivää 日本",
        `it arrives whole, on one line (got ${JSON.stringify(events)})`,
      );
      ctx.expect(
        events[1]?.kind === "key" && events[1].scanCodeHex === "1C",
        "and then Enter",
      );
    },
  },
];
