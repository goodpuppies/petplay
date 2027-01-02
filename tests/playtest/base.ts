/**
 * The base tests: what every build that is offered must do, so that nobody can pick themselves
 * into a PetPlay they cannot get out of. `utils/base-tests.ts` runs them in the compiled program
 * (they are embedded in it), against a stand-in for GitHub it serves, with the wrist menu and
 * Settings in their own actors as VR has them.
 *
 * Only what is needed to leave a bad build belongs here; everything else is an ordinary playtest.
 * When a step is added or checks more, raise `BASE_TESTS_VERSION` (classes/branchBuild.ts).
 */
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { getSetting } from "../../classes/settings.ts";
import { typeLikeSceneKeyboard } from "../../classes/environment/keyboard/keyboardFocus.ts";
import { ICON_CODEPOINTS } from "../../classes/environment/ui/icons.tsx";
import { findText, pressText, type Split, useSplit } from "./lib/split.ts";

export type BaseStep = PlaytestStep & {
  /** Needs a program that can update itself, not a checkout. */
  compiled?: boolean;
  /** PetPlay starts again at the end of it. */
  restarts?: boolean;
};

/** The channel the stand-in offers a build on (utils/base-tests.ts), and one it must not. */
const CHANNEL = "base-test";
const UNTESTED_CHANNEL = "untested-branch";
/** Swapping a program in means copying, checking and starting some 400 MB. */
const INSTALL_MS = 240_000;

const SETTINGS_ICON = String.fromCodePoint(ICON_CODEPOINTS.settings);

const shows = (split: Split, text: string | ((text: string) => boolean)) =>
  findText(split, "settings:", text);
const press = (ctx: PlaytestContext, split: Split, text: string) =>
  pressText(ctx, split, "settings:", text);

/** From the wrist to Settings → Install, by clicking. */
async function openInstallPage(ctx: PlaytestContext, split: Split): Promise<boolean> {
  return await pressText(ctx, split, "chrome:", SETTINGS_ICON, "left") &&
    await press(ctx, split, "Install") &&
    await ctx.waitFor(() => shows(split, "Update Channel"), "Settings has its Install page");
}

async function start(ctx: PlaytestContext): Promise<Split | null> {
  // While webxr still has the menu to aim by; the hand then stays there.
  await ctx.t.faceWristMenu();
  const split = await useSplit(ctx);
  return split && ctx.expect(split.settings, "the Settings window has started") ? split : null;
}

/** Presses `button` and waits for the installer to finish, which then reports `done`. */
async function runsInstaller(ctx: PlaytestContext, split: Split, button: string, done: string) {
  if (!await press(ctx, split, button)) return;
  if (!await ctx.waitFor(() => shows(split, "UPDATING"), `${button} starts the installer`)) return;
  const ended = async () => !await shows(split, "UPDATING");
  if (!await ctx.waitFor(ended, "the installer finishes", INSTALL_MS)) return;
  const reported = () => shows(split, (text) => text.startsWith(done));
  if (await ctx.waitFor(reported, `it reports "${done}"`)) return;
  // The installer's own error is among these, and in no log.
  const texts = (await split.texts("settings:")).map(({ text }) => text);
  ctx.expect(false, `Settings shows: ${texts.join(" | ")}`);
}

async function pressRestart(ctx: PlaytestContext): Promise<void> {
  const split = await useSplit(ctx);
  if (split) await press(ctx, split, "RESTART");
}

export const steps: BaseStep[] = [
  {
    name: "settings-open",
    run: async (ctx) => {
      const split = await start(ctx);
      if (split) await openInstallPage(ctx, split);
    },
  },
  {
    name: "channels-listed",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !await press(ctx, split, "Update Channel")) return;
      await ctx.waitFor(() => shows(split, CHANNEL), "the picker lists the channels", 20_000);
      ctx.expect(await shows(split, "stable"), "with stable");
      ctx.expect(!await shows(split, UNTESTED_CHANNEL), "without the untested one");
    },
  },
  {
    name: "channel-searched",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !await press(ctx, split, "Search update channels")) return;
      for (const char of CHANNEL) {
        typeLikeSceneKeyboard({ kind: "key", scanCode: 0, scanCodeHex: "1E", char, pressed: true });
      }
      await ctx.waitFor(async () => !await shows(split, "stable"), "typing narrows the list");
      ctx.expect(await shows(split, CHANNEL), "to what was searched for");
    },
  },
  {
    name: "channel-picked",
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !await press(ctx, split, CHANNEL)) return;
      await ctx.waitFor(() => shows(split, "Updates"), "picking one goes back to the page");
      await ctx.waitFor(
        () => getSetting("updateChannel")?.endsWith(`#${CHANNEL}`),
        "and follows that channel",
      );
    },
  },
  {
    name: "update-installed",
    compiled: true,
    run: async (ctx) => {
      const split = await useSplit(ctx);
      if (!split || !await press(ctx, split, "CHECK")) return;
      await runsInstaller(ctx, split, "SWITCH", "Installed ");
    },
  },
  { name: "restarted", compiled: true, restarts: true, run: pressRestart },
  {
    name: "rolled-back",
    compiled: true,
    run: async (ctx) => {
      const split = await start(ctx);
      if (!split || !await openInstallPage(ctx, split)) return;
      ctx.expect(await shows(split, CHANNEL), "the picked channel is still followed");
      await runsInstaller(ctx, split, "ROLL BACK", "Rolled back to ");
    },
  },
  { name: "restarted-again", compiled: true, restarts: true, run: pressRestart },
  {
    name: "channel-picked-again",
    compiled: true,
    run: async (ctx) => {
      const split = await start(ctx);
      if (!split || !await openInstallPage(ctx, split)) return;
      if (!await press(ctx, split, "Update Channel")) return;
      if (!await ctx.waitFor(() => shows(split, "Current"), "the picker opens", 20_000)) return;
      if (!await press(ctx, split, "stable")) return;
      await ctx.waitFor(
        () => !getSetting("updateChannel")?.endsWith(`#${CHANNEL}`),
        "and stable can be picked",
      );
    },
  },
];
