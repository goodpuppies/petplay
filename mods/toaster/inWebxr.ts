/** Runs in `webxr`: takes messages for the HUD and mounts what draws them. */
import {
  type HudMessage,
  TOASTER_CHANNEL,
  type ToasterChannelData,
} from "@petplay/classes/toasterTypes.ts";
import { getBuildInfo } from "@petplay/classes/buildInfo.ts";
import { takeRestartMark } from "@petplay/classes/restart.ts";
import { leadingEmoji } from "@petplay/classes/emoji.ts";
import { pictureShown } from "@petplay/classes/pictureShown.ts";
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { ToasterStatus } from "./actor.ts";
import { CONFIG_CHANNEL } from "./channel.ts";
import type { ToasterConfig } from "./config.ts";
import { Held } from "./held.ts";
import { TOASTER_LOADED } from "./loaded.ts";
import { MAX_NOTICES } from "./notices.ts";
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

const held = new Held(MAX_NOTICES);
const PICTURE_POLL_MS = 250;
let picturePoll: ReturnType<typeof setInterval> | null = null;

function stopWaiting(): void {
  if (picturePoll != null) clearInterval(picturePoll);
  picturePoll = null;
}

/** Keeps a message, and its sound, until the headset shows a picture to see it in. */
function hold(message: HudMessage): void {
  held.add(message);
  picturePoll ??= setInterval(() => {
    if (!pictureShown()) return;
    stopWaiting();
    for (const message of held.take()) receive({ op: "show", message });
  }, PICTURE_POLL_MS);
}

/** Whether the message was taken; a toast that was not goes to the wrist. */
function receive(data: ToasterChannelData): boolean {
  switch (data.op) {
    case "show": {
      const config = getConfig();
      if (!config.hud) return false;
      // Also while others still wait, to keep their order.
      if (held.waiting || !pictureShown()) {
        hold(data.message);
        return true;
      }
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
      held.remove(data.id);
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
  registerSounds();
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
  receive({ op: "show", message: TOASTER_LOADED });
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
    stopWaiting();
    held.take();
    notices.clear();
    clearSpatial();
  };
}
