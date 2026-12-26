/** Runs in `webxr`: takes messages for the HUD and mounts what draws them. */
import { TOASTER_CHANNEL, type ToasterChannelData } from "@petplay/classes/toasterTypes.ts";
import { getBuildInfo } from "@petplay/classes/buildInfo.ts";
import { takeRestartMark } from "@petplay/classes/restart.ts";
import { leadingEmoji } from "@petplay/classes/emoji.ts";
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { ToasterStatus } from "./actor.ts";
import { CONFIG_CHANNEL } from "./channel.ts";
import type { ToasterConfig } from "./config.ts";
import { ToasterOverlay } from "./overlay.tsx";
import { registerSounds } from "./sounds.ts";
import { clearSpatial, hideSpatial, showSpatial } from "./spatialInbox.ts";
import { getConfig, notices, playNoticeSound, setConfig } from "./store.ts";

/** Actors are named `webxr@<uuid>` in the text of logs and errors; the name is enough here. */
const ACTOR_UUID = /@[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** Takes an emoji off the start of the text to be the icon, if there is none. */
function withIcon<T extends { text: string; icon?: string }>(message: T): T {
  const found = message.icon ? null : leadingEmoji(message.text);
  return found && found.rest !== "" ? { ...message, icon: found.emoji, text: found.rest } : message;
}

/** Whether the message was taken; a toast that was not goes to the wrist. */
function receive(data: ToasterChannelData): boolean {
  switch (data.op) {
    case "show": {
      const config = getConfig();
      if (!config.hud) return false;
      const message = withIcon({
        ...data.message,
        text: data.message.text.replace(ACTOR_UUID, ""),
      });
      const isNew = notices.show(message, config.seconds, performance.now());
      if (isNew && message.sound !== false) {
        playNoticeSound(message.kind ?? "generic", message.sound);
      }
      return true;
    }
    case "hide":
      notices.hide(data.id, performance.now());
      return true;
    case "showSpatial":
      return getConfig().spatial && showSpatial(withIcon(data.message));
    case "hideSpatial":
      hideSpatial(data.id);
      return true;
  }
}

export default async function inWebxr() {
  // Not waited for: messages can show before their sounds are read.
  void registerSounds();
  const actor = await PostMan.find("toaster");
  if (actor) {
    const status = await PostMan.PostMessage(
      { target: actor, type: "GETSTATE", payload: null },
      true,
    ) as ToasterStatus;
    setConfig(status.config);
  }
  const removals = [
    onModMessage(CONFIG_CHANNEL, (data) => setConfig(data as ToasterConfig)),
    onModMessage(TOASTER_CHANNEL, (data) => receive(data as ToasterChannelData)),
    sceneOverlays.set({ id: "toaster", Component: ToasterOverlay }),
  ];
  receive({
    op: "show",
    message: {
      icon: "🍞",
      text: "Toaster loaded",
      sound: new URL("./sounds/toaster.wav", import.meta.url).href,
    },
  });
  const before = takeRestartMark();
  if (before) {
    const { version } = getBuildInfo();
    receive({
      op: "show",
      message: before.crashed
        ? { kind: "warning", text: "PetPlay crashed and started again", seconds: 10 }
        : before.version === version
        ? { icon: "✅", text: "PetPlay is back", seconds: 8 }
        : { icon: "🎉", text: `PetPlay is now ${version}`, seconds: 10 },
    });
  }
  return () => {
    for (const remove of removals.reverse()) remove();
    notices.clear();
    clearSpatial();
  };
}
