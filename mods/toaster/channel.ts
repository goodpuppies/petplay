/** The mod's own messages from its actor to its code in `webxr`: the settings. */
import { PostMan } from "@petplay/submodules/stageforge/mod.ts";
import type { ToasterConfig } from "./config.ts";

export const CONFIG_CHANNEL = "toaster-config";

export async function deliverConfig(config: ToasterConfig): Promise<void> {
  const target = await PostMan.find("webxr");
  if (target == null) return;
  PostMan.PostMessage({
    target,
    type: "MODMESSAGE",
    payload: { channel: CONFIG_CHANNEL, data: config },
  });
}
