/** The mod's own messages from its actor to its code in `webxr`: the settings. */
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { HudConfig } from "./config.ts";

export const CONFIG_CHANNEL = "hud-messages-config";

export async function deliverConfig(config: HudConfig): Promise<void> {
  const target = await PostMan.find("webxr");
  if (target == null) return;
  PostMan.PostMessage({
    target,
    type: "MODMESSAGE",
    payload: { channel: CONFIG_CHANNEL, data: config },
  });
}
