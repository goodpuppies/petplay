/** Stand-in desktopSource for `source-picker.ts`: made-up windows, with one picture for them all. */
import { actorState, PostMan } from "../../../submodules/stageforge/mod.ts";

const WINDOWS = [
  ["Lo-fi beats to sew to", "firefox"],
  ["petplay - scene.tsx - Code", "code"],
  ["#general", "discord"],
  ["fox_ears_v3_final_final.blend", "blender"],
  ["Home - Downloads", "org.kde.dolphin"],
  ["deno task check", "konsole"],
  ["Commission notes with a long name", "kate"],
  ["Reference board", "pureref"],
  ["Library", "steam"],
  ["Avatar project", "Unity"],
];
const PICTURE = new URL("../../../resources/ui/wallpaper.png", import.meta.url);
const state = actorState({ name: "windowSource", snapshots: 0 });

new PostMan(state, {
  __HEALTH__: () => ({ snapshots: state.snapshots }),
  LISTWINDOWS: () =>
    WINDOWS.map(([title, app], index) => ({
      id: `test-${index}`,
      title,
      app,
      pid: 1,
      x: 0,
      y: 0,
      width: 1600,
      height: 900,
      minimized: app === "kate",
      active: false,
    })),
  SNAPSHOT: async ({ path }: { path: string }) => {
    state.snapshots++;
    await Deno.copyFile(PICTURE, path);
    return { width: 384, height: 216 };
  },
});
