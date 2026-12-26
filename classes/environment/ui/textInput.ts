/**
 * Typing into PetPlay's own UI with the VR keyboard. The keyboard is in `webxr`; the UI may be in
 * another actor, which then sets a host that asks `webxr` for the keys (`petplay/settingsUi.tsx`).
 */
import { captureKeyboard } from "../keyboard/keyboardFocus.ts";
import type { KeyboardLogicEvent } from "../keyboard/types.ts";

type Field = { onKey: (event: KeyboardLogicEvent) => void; onLost: () => void };

let field: Field | null = null;

/** Takes or gives back the keyboard. */
export type TextInputHost = (active: boolean) => void;

let releaseLocal: (() => void) | null = null;
const localHost: TextInputHost = (active) => {
  releaseLocal?.();
  releaseLocal = active ? captureKeyboard(deliverTextKey, loseTextInput) : null;
};
let host = localHost;

export function setTextInputHost(next: TextInputHost | null): void {
  host = next ?? localHost;
}

/** Sends the keyboard's keys to `next` until the returned function is called or it is lost. */
export function beginTextInput(next: Field): () => void {
  field = next;
  host(true);
  return () => {
    if (field !== next) return;
    field = null;
    host(false);
  };
}

export function deliverTextKey(event: KeyboardLogicEvent): void {
  field?.onKey(event);
}

/** Something else took the keyboard. */
export function loseTextInput(): void {
  const lost = field;
  field = null;
  lost?.onLost();
}
