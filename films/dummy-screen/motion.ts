/** How Alice carries the screen, known to both the app that moves it and the film that draws her. */
import { recordingNow } from "@petplay/classes/environment/audioRecording.ts";
import type { DisplayPose } from "@petplay/classes/sharedScene/displayDelegate.ts";

export const CENTER = [0.05, 1.42, -1.15] as const;
/** Turned a little toward the user, who stands at the origin. */
const YAW = 0.05;

export function carriedAt(time: number = recordingNow()): DisplayPose {
  const t = time / 1000;
  const yaw = YAW + 0.05 * Math.sin(t * 0.9);
  return {
    position: [
      CENTER[0] + 0.035 * Math.sin(t * 1.1),
      CENTER[1] + 0.018 * Math.sin(t * 1.7),
      CENTER[2] + 0.02 * Math.sin(t * 0.8),
    ],
    orientation: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
    scale: [1, 1, 1],
  };
}
