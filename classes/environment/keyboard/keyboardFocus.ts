/**
 * Which desktop the VR keyboard types into. The scene's keyboard goes to this machine's desktop
 * unless a display showing another machine's desktop was clicked last; clicking a display of this
 * machine's desktop takes it back. One scene per worker, so module state is enough.
 *
 * It also records whether a display has the keyboard at all (clicked or scrolled last, and no
 * click elsewhere since): the lab page's keys go to the desktop only then.
 */
import type { KeyboardSink } from "./types.ts";

/** `sink` null: the display shows this machine's desktop, typed into through `local`. */
let focused: { owner: string; sink: KeyboardSink | null } | null = null;

/** `owner` (a display id) now takes the keyboard: its own sink, or null for the local desktop. */
export function focusKeyboard(owner: string, sink: KeyboardSink | null): void {
  focused = { owner, sink };
}

/** The display that has the keyboard (clicked or scrolled last), if any. */
export function keyboardFocusOwner(): string | null {
  return focused?.owner ?? null;
}

/** A click somewhere other than a display: no display has the keyboard any more. */
export function clearKeyboardFocus(): void {
  focused = null;
}

/** Give the keyboard back if `owner` has it (its display closed or changed feed). */
export function releaseKeyboard(owner: string): void {
  if (focused?.owner === owner) focused = null;
}

let sceneKeyboard: KeyboardSink | null = null;

/** The scene's routed keyboard (what the VR keyboard types through), while a scene is mounted. */
export function setSceneKeyboard(sink: KeyboardSink | null): void {
  sceneKeyboard = sink;
}

/**
 * Types an outside keyboard (the lab page's) into the same desktop the VR keyboard would.
 * @returns false while no scene is mounted.
 */
export function typeLikeSceneKeyboard(event: Parameters<KeyboardSink>[0]): boolean {
  if (sceneKeyboard == null) return false;
  sceneKeyboard(event);
  return true;
}

/** Routes to the focused desktop's sink, else `local`. */
export function focusedKeyboard(local: KeyboardSink): KeyboardSink {
  return (event) => (focused?.sink ?? local)(event);
}
