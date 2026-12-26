/**
 * The HUD Messages mod as a video, for looking at and listening to changes in it:
 *
 *   deno task playtest hud-messages-demo --video --size=1920x1080 --fov=30 --look=17,-11 \
 *     --background=<picture>
 */
import type { PlaytestStep } from "../../utils/playtest.ts";
import { getSetting, setSetting } from "../../classes/settings.ts";
import {
  hideSpatialMessage,
  showHudMessage,
  showSpatialMessage,
} from "../../classes/hudMessages.ts";
import { sceneOverlays } from "../../classes/mods/contributions.ts";
import { getConfig, setConfig } from "../../mods/hud-messages/store.ts";

/** From 0 to 100% of the progress notice. */
const DOWNLOAD_MS = 4_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const steps: PlaytestStep[] = [
  {
    name: "turn-on",
    run: async (ctx) => {
      setSetting("disabledMods", getSetting("disabledMods").filter((id) => id !== "hud-messages"));
      await ctx.waitFor(
        () => sceneOverlays.get().some((overlay) => overlay.id === "hud-messages"),
        "the mod starts",
      );
      // The mod's own sounds, also where Half-Life 2 is installed: those are what everyone has.
      setConfig({ ...getConfig(), gameSounds: false });
      await sleep(1000);
    },
  },
  {
    name: "one-by-one",
    run: async () => {
      await showHudMessage({ text: "Press the menu button for help!", kind: "hint", seconds: 7 });
      await sleep(1300);
      await showHudMessage({ text: "🤝 Ellie connected", seconds: 6 });
      await sleep(1300);
      await showHudMessage({ text: "Undone Prop", kind: "undo", seconds: 3 });
      await sleep(1100);
      await showHudMessage({ text: "You've hit the Props limit!", kind: "error", seconds: 5 });
      await sleep(1300);
      await showHudMessage({ text: "Cleaned up all Props", kind: "cleanup", seconds: 4 });
      await sleep(1300);
    },
  },
  {
    name: "progress",
    run: async () => {
      const link = { id: "link", icon: "🔗" };
      await showHudMessage({ ...link, text: "Connecting to Friend", progress: null });
      await sleep(1600);
      await showHudMessage({ ...link, icon: "🤝", text: "Linked with Friend", progress: 1 });
      await sleep(700);
      const download = { id: "download", icon: "📦" };
      const start = performance.now();
      for (let progress = 0; progress < 1;) {
        const text = `Downloading avatar ${Math.floor(progress * 100)}%`;
        await showHudMessage({ ...download, text, progress });
        await sleep(40);
        progress = (performance.now() - start) / DOWNLOAD_MS;
      }
      await showHudMessage({ ...download, text: "Downloading avatar 100%", progress: 1 });
      await sleep(600);
      await showHudMessage({ ...download, icon: "✅", text: "Avatar downloaded", progress: 1 });
      await sleep(900);
    },
  },
  {
    name: "burst",
    run: async () => {
      const lines = [
        "🔥 Hot reload: look.tsx",
        "🐌 Low performance: 41 of 90 fps",
        "🚀 Performance is back: 90 fps",
        "👋 Friend left",
      ];
      for (const text of lines) {
        await showHudMessage({ text, seconds: 4 });
        await sleep(260);
      }
      await sleep(1800);
    },
  },
  {
    name: "in-the-world",
    run: async () => {
      const at = { group: "ellie", position: [0.2, 1.5, -1.3] as const };
      await showSpatialMessage({
        ...at,
        id: "name",
        style: "nameplate",
        text: "Ellie",
        color: "#ffd24a",
      });
      await sleep(600);
      await showSpatialMessage({
        ...at,
        id: "one",
        style: "chat",
        text: "hey, can you see this?",
        sound: true,
      });
      await sleep(1100);
      await showSpatialMessage({
        ...at,
        id: "two",
        style: "chat",
        icon: "🦊",
        text: "it is above my head",
        sound: true,
      });
      await sleep(2600);
      for (const id of ["one", "two", "name"]) await hideSpatialMessage(id);
      await sleep(500);
    },
  },
];
