/** Runs in `webxr`: takes messages for the HUD and mounts what draws them. */
import { HUD_CHANNEL, type HudChannelData } from "@petplay/classes/hudMessageTypes.ts";
import { sceneOverlays } from "@petplay/classes/mods/contributions.ts";
import { onModMessage } from "@petplay/classes/mods/modMessages.ts";
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { HudStatus } from "./actor.ts";
import { CONFIG_CHANNEL } from "./channel.ts";
import type { HudConfig } from "./config.ts";
import { HudMessagesOverlay } from "./overlay.tsx";
import { registerSounds } from "./sounds.ts";
import { clearSpatial, hideSpatial, showSpatial } from "./spatialInbox.ts";
import { getConfig, notices, playNoticeSound, setConfig } from "./store.ts";

/** Actors are named `webxr@<uuid>` in the text of logs and errors; the name is enough here. */
const ACTOR_UUID = /@[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** Whether the message was taken; a toast that was not goes to the wrist. */
function receive(data: HudChannelData): boolean {
  switch (data.op) {
    case "show": {
      const config = getConfig();
      if (!config.hud) return false;
      const message = { ...data.message, text: data.message.text.replace(ACTOR_UUID, "") };
      const isNew = notices.show(message, config.seconds, performance.now());
      if (isNew && message.sound !== false) playNoticeSound(message.kind ?? "generic");
      return true;
    }
    case "hide":
      notices.hide(data.id, performance.now());
      return true;
    case "showSpatial":
      return getConfig().spatial && showSpatial(data.message);
    case "hideSpatial":
      hideSpatial(data.id);
      return true;
  }
}

export default async function inWebxr() {
  // Not waited for: the synthesized sounds are ready at once, the game's follow.
  void registerSounds();
  const actor = await PostMan.find("hud_messages");
  if (actor) {
    const status = await PostMan.PostMessage(
      { target: actor, type: "GETSTATE", payload: null },
      true,
    ) as HudStatus;
    setConfig(status.config);
  }
  const removals = [
    onModMessage(CONFIG_CHANNEL, (data) => setConfig(data as HudConfig)),
    onModMessage(HUD_CHANNEL, (data) => receive(data as HudChannelData)),
    sceneOverlays.set({ id: "hud-messages", Component: HudMessagesOverlay }),
  ];
  return () => {
    for (const remove of removals.reverse()) remove();
    notices.clear();
    clearSpatial();
  };
}
