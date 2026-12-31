/**
 * The trigger and grip of each hand, before anything of PetPlay's has acted on them, and who has
 * them: a gesture made with both hands takes them from the UI ({@link setHandsBusy}). To the UI
 * they are then let go, so a window that was just grabbed is dropped as usual.
 */
type Hand = "left" | "right";
export type HandButtons = {
  trigger: boolean;
  squeeze: boolean;
  /** How hard the grip is squeezed (0-1), where the controller tells. */
  force?: number | null;
  /** How far the stick is pushed (0-1). */
  stick?: number;
};

type HandState = { pressed: HandButtons | null; taken: HandButtons };
const hands: Record<Hand, HandState> = {
  left: { pressed: null, taken: { trigger: false, squeeze: false } },
  right: { pressed: null, taken: { trigger: false, squeeze: false } },
};
let busy = false;

/** Something else uses both hands, such as a gesture: their lasers and buttons do nothing. */
export function setHandsBusy(next: boolean): void {
  busy = next;
  if (!busy) return;
  for (const { taken } of [hands.left, hands.right]) taken.trigger = taken.squeeze = true;
}

export const areHandsBusy = (): boolean => busy;

/** Every frame, from the controller; null while the hand has none. */
export function setHandButtons(hand: Hand, pressed: HandButtons | null): void {
  const state = hands[hand];
  state.pressed = pressed;
  if (busy) return;
  // A button that was held for the gesture counts again once it was let go.
  if (!pressed?.trigger) state.taken.trigger = false;
  if (!pressed?.squeeze) state.taken.squeeze = false;
}

/** What the hand really presses, whatever its laser is on. */
export const getHandButtons = (hand: Hand): Readonly<HandButtons> | null => hands[hand].pressed;

/** Buttons the UI must not act on. */
export const takenHandButtons = (hand: Hand): Readonly<HandButtons> => hands[hand].taken;
