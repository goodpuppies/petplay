/**
 * Settings → Install → Update Channel: the picker lists the channels, finds one by typing, scrolls,
 * and follows the one clicked; a failed listing can be tried again. GitHub is a stand-in
 * (`fixtures/github.ts`). Run with `deno task playtest update-channel`.
 */
// @deno-types="@types/three/webgpu"
import * as THREE from "three/webgpu";
import type { PlaytestContext, PlaytestStep } from "../../utils/playtest.ts";
import { typeLikeSceneKeyboard } from "../../classes/environment/keyboard/keyboardFocus.ts";
import { getSetting } from "../../classes/settings.ts";
import { fakeGitHub } from "./fixtures/github.ts";
import {
  aim,
  closeSettingsWindow,
  openSettingsWindow,
  settingsPart,
  settingsToggle as pressRow,
  worldOf,
} from "./lib/steps.ts";

const key = (scanCodeHex: string, char?: string) =>
  typeLikeSceneKeyboard({ kind: "key", scanCode: 0, scanCodeHex, char, pressed: true });
const onPage = (ctx: PlaytestContext, text: string) => {
  const page = settingsPart(ctx, "settingsPage");
  return page && ctx.textObject(page, text);
};
const SEARCH = "Search update channels";
const github = fakeGitHub();

export const steps: PlaytestStep[] = [
  {
    name: "failed",
    run: async (ctx) => {
      github.install();
      github.failing = true;
      if (!await openSettingsWindow(ctx, "Install", "Update Channel")) return;
      if (!await pressRow(ctx, "Update Channel")) return;
      await ctx.waitFor(() => onPage(ctx, "Could not load channels"), "a failure shows");
      ctx.expect(onPage(ctx, "stable"), "stable is there without a listing");
    },
  },
  {
    name: "retry",
    run: async (ctx) => {
      github.failing = false;
      await pressRow(ctx, "RETRY");
      await ctx.waitFor(() => onPage(ctx, "voice-typing"), "trying again lists the channels");
      ctx.expect(!onPage(ctx, "Could not load channels"), "and the failure is gone");
    },
  },
  {
    name: "scroll",
    run: async (ctx) => {
      const line = onPage(ctx, "voice-typing");
      if (!ctx.expect(line, "a line to point at")) return;
      // From where the user is; a text's own axes face away from them.
      aim(ctx, "right", new THREE.Vector3(0, 1.5, 0), worldOf(line!).position);
      await ctx.settle();
      const input = ctx.t.input.right;
      input.joystickY = -1;
      await ctx.waitFor(() => onPage(ctx, "topic-30"), "the thumbstick scrolls to the last", 8000);
      input.joystickY = 0;
    },
  },
  {
    name: "search",
    run: async (ctx) => {
      if (!await pressRow(ctx, SEARCH)) return;
      for (const char of "zzz") key("1E", char);
      await ctx.waitFor(() => onPage(ctx, "No matches"), "nonsense finds nothing");
      for (let i = 0; i < 3; i++) key("0E");
      for (const char of "android") key("1E", char);
      await ctx.waitFor(() => onPage(ctx, "Hidden: android"), "an untested branch is only named");
      ctx.expect(!onPage(ctx, "android"), "and cannot be picked");
      for (let i = 0; i < 7; i++) key("0E");
      for (const char of "FRIEND") key("1E", char);
      await ctx.waitFor(() => onPage(ctx, "hand-menu"), "a repo's name finds its branches");
      ctx.expect(!onPage(ctx, "voice-typing"), "and no others");
    },
  },
  {
    name: "pick",
    run: async (ctx) => {
      if (!await pressRow(ctx, "hand-menu")) return;
      await ctx.waitFor(() => onPage(ctx, "Updates"), "picking one goes back to the page");
      ctx.expect(
        getSetting("updateChannel") === "Friend/petplay#hand-menu",
        "and follows that channel",
      );
      ctx.expect(onPage(ctx, "CHECK"), "without installing it");
    },
  },
  {
    name: "marked",
    run: async (ctx) => {
      if (!await pressRow(ctx, "Update Channel")) return;
      await ctx.waitFor(() => onPage(ctx, "Current"), "it is marked in the list");
    },
  },
  {
    name: "close",
    run: async (ctx) => {
      github.restore();
      await closeSettingsWindow(ctx);
    },
  },
];
