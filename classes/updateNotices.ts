/** What the HUD shows while an update installs and PetPlay restarts into it, wherever it was started. */
import type { HudMessage } from "./toasterTypes.ts";
import type { UpdateProgress } from "./updater.ts";

/** One notice at a time: installing, installed, restarting. */
export const UPDATE_NOTICE_ID = "petplay-update";

/** Where each phase of an install starts and ends on one bar; the download takes most of the time. */
const PHASES: Record<UpdateProgress["phase"], readonly [from: number, to: number]> = {
  preparing: [0, 0.02],
  indexing: [0.02, 0.05],
  downloading: [0.05, 0.85],
  verifying: [0.85, 0.88],
  copying: [0.88, 0.91],
  testing: [0.91, 0.95],
  installing: [0.95, 0.97],
  registering: [0.97, 0.99],
  removing: [0, 0.5],
};
const MIN_CHANGE = 0.01;

/**
 * Turns an installer's progress into updates of one notice, as few as the bar needs. `done` fills
 * the bar and lets it go; not after a failure, whose own notice replaces it.
 */
export function installNotices(
  text: string,
  show: (message: HudMessage) => void,
): { step: (step: UpdateProgress) => void; done: () => void } {
  let shown = 0;
  const send = (progress: number) => show({ id: UPDATE_NOTICE_ID, icon: "📦", text, progress });
  send(0);
  const step = ({ phase, receivedBytes, totalBytes }: UpdateProgress) => {
    const [from, to] = PHASES[phase];
    const part = totalBytes ? Math.min(1, receivedBytes / totalBytes) : 0;
    const progress = from + (to - from) * part;
    if (progress < shown + MIN_CHANGE) return;
    shown = progress;
    send(progress);
  };
  return { step, done: () => send(1) };
}

/** Its bar keeps sweeping until PetPlay is gone: how long a restart takes isn't known. */
export const RESTARTING_NOTICE: HudMessage = {
  id: UPDATE_NOTICE_ID,
  icon: "🔄",
  text: "Restarting PetPlay",
  progress: null,
};
