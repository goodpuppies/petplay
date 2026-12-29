/**
 * Types text where the VR keyboard types: a text field of PetPlay's own, the desktop of the display
 * clicked last (also another machine's), or this machine's focused window. From any actor.
 * Line breaks become spaces, so nothing is ever sent by typing it; `pressEnter` does that.
 */
import { PostMan } from "../submodules/stageforge/mod.ts";

// deno-lint-ignore no-control-regex
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

/**
 * Whether it was typed; false without a scene.
 *
 * `over` is what you typed just before and `text` takes the place of; only what differs is erased
 * and typed. When the user has clicked elsewhere or pressed a key of the VR keyboard since, nothing
 * is erased, and only the words `text` has more are typed.
 */
export async function typeText(text: string, over = ""): Promise<boolean> {
  const line = oneLine(text);
  if (line === "" && over === "") return true;
  const webxr = await PostMan.find("webxr");
  if (!webxr) return false;
  return await PostMan.PostMessage(
    { target: webxr, type: "TYPETEXT", payload: { text: line, over: oneLine(over) } },
    true,
  ) === true;
}

/** Presses Enter where {@link typeText} types, after what was typed before. False without a scene. */
export async function pressEnter(): Promise<boolean> {
  const webxr = await PostMan.find("webxr");
  if (!webxr) return false;
  return await PostMan.PostMessage(
    { target: webxr, type: "PRESSENTER", payload: null },
    true,
  ) === true;
}
