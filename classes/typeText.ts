/**
 * Types text where the VR keyboard types: a text field of PetPlay's own, the desktop of the display
 * clicked last (also another machine's), or this machine's focused window. From any actor.
 * Line breaks become spaces, so nothing is ever sent by typing it.
 */
import { PostMan } from "../submodules/stageforge/mod.ts";

/** Whether it was typed; false without a scene. */
export async function typeText(text: string): Promise<boolean> {
  // deno-lint-ignore no-control-regex
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  if (line === "") return true;
  const webxr = await PostMan.find("webxr");
  if (!webxr) return false;
  return await PostMan.PostMessage(
    { target: webxr, type: "TYPETEXT", payload: { text: line } },
    true,
  ) === true;
}
