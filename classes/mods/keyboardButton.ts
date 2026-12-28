/** Changes what a mod's keyboard button (`mod.shell.addKeyboardButton`) shows, from any actor. */
import { type ActorId, PostMan } from "../../submodules/stageforge/mod.ts";
import type { KeyboardButtonState } from "./mod.ts";

export async function setKeyboardButton(id: string, state: KeyboardButtonState): Promise<void> {
  const target: ActorId | null = await PostMan.find("webxr");
  if (target) PostMan.PostMessage({ target, type: "MODSETKEYBOARDBUTTON", payload: { id, state } });
}
