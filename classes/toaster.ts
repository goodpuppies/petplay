/**
 * Messages in the headset, from any actor: at the edge of the view (the HUD), or at a place in the
 * scene. The Toaster mod (`mods/system/toaster/`) draws them; while it is off nothing is shown and these
 * resolve to `false`.
 *
 * ```ts
 * await showHudMessage({ text: "Ellie connected" });
 * await showHudMessage({ id: "download", text: "Downloading", progress: 0.4 });
 * await showSpatialMessage({ id: "chat-1", group: "ellie", style: "chat", text: "hi", position, seconds: 8 });
 * ```
 *
 * For debug information, prefer `logNotice` (`logging.ts`) or a mod's `mod.notice`: it also
 * reaches the log. The log hides people's names, so text with a name in it has to come this way.
 *
 * Code running in `webxr` that has a moving thing to label can skip messages altogether:
 * `spatialMessages` (`classes/mods/contributions.ts`) takes a function for the position.
 */
import { type ActorId, PostMan } from "../submodules/stageforge/mod.ts";
import {
  type HudMessage,
  type SpatialMessage,
  TOASTER_CHANNEL,
  type ToasterChannelData,
} from "./toasterTypes.ts";
import { deliverModMessage } from "./mods/modMessages.ts";

export type { HudMessage, HudMessageOptions, MessageKind, SpatialMessage } from "./toasterTypes.ts";

/** `webxr` can be replaced by a new actor, so its id is looked up again now and then. */
const LOOKUP_MS = 5_000;
let webxr: { id: ActorId | null; at: number } | null = null;

async function send(data: ToasterChannelData): Promise<boolean> {
  if (deliverModMessage({ channel: TOASTER_CHANNEL, data })) return true;
  try {
    if (webxr == null || Date.now() - webxr.at > LOOKUP_MS) {
      webxr = { id: await PostMan.find("webxr"), at: Date.now() };
    }
    // This worker is `webxr`, and nothing here took it.
    if (webxr.id == null || webxr.id === PostMan.state.id) return false;
    return await PostMan.PostMessage({
      target: webxr.id,
      type: "MODMESSAGE",
      payload: { channel: TOASTER_CHANNEL, data },
    }, true) === true;
  } catch {
    webxr = null;
    return false;
  }
}

/** Shows a message at the edge of the view. Whether it was shown. */
export function showHudMessage(message: HudMessage): Promise<boolean> {
  return send({ op: "show", message });
}

/** Removes the message shown with this id. */
export function hideHudMessage(id: string): Promise<boolean> {
  return send({ op: "hide", id });
}

/** Shows text at a place in the scene, or moves or changes the one with the same id. */
export function showSpatialMessage(message: SpatialMessage): Promise<boolean> {
  return send({ op: "showSpatial", message });
}

export function hideSpatialMessage(id: string): Promise<boolean> {
  return send({ op: "hideSpatial", id });
}
