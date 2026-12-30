/**
 * What makes a trigger press a click, the same in the world and in every UI actor (`settingsUi`,
 * `chromeUi`, scene sources).
 */

/** A longer press is not a click. */
export const RAY_CLICK_MS = 600;

/** When webxr read the controller, as `RAYINPUT` carries it: each worker's clock has its own zero. */
export function rayInputSentAt(): number {
  return performance.timeOrigin + performance.now();
}

/**
 * The time of a `RAYINPUT`'s pointer events, on this worker's clock. A press lasts as long as the
 * trigger was held: an actor busy with a slow frame gets the release late, and by its own time a
 * short click would be too long for one.
 */
export function rayInputTime(sentAt: number | undefined): number {
  return sentAt == null ? performance.now() : sentAt - performance.timeOrigin;
}
