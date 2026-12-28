/** Presses on things inside a `GrabBox`, which leaves the trigger to its contents. */
import { pulseForPointerEvent } from "../environment/haptics.ts";

type PressEvent = Parameters<typeof pulseForPointerEvent>[0] & { stopPropagation: () => void };

let held = false;
/** Whether this user holds the app's object: the trigger resizes it then (`sharedObject.tsx`). */
export function setObjectHeld(value: boolean): void {
  held = value;
}

/**
 * Props for a mesh that is pressed with the laser and the trigger: `<mesh {...pressable(press)}>`.
 * A hand can be inside something it presses: that needs a material with `side={THREE.DoubleSide}`.
 */
export function pressable<Event extends PressEvent>(onPress: (event: Event) => void) {
  return {
    pointerEvents: "auto" as const,
    pointerEventsType: { allow: "ray" },
    onPointerDown: (event: Event) => {
      if (held) return;
      event.stopPropagation();
      pulseForPointerEvent(event, "click");
      onPress(event);
    },
  };
}
