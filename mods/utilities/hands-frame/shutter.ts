/** The camera sound: public domain, see `README.md`. */
import {
  CUE_SAMPLE_RATE,
  decodeAudio,
  registerAudioCue,
} from "@petplay/classes/environment/raylibAudioContext.ts";
import { getPetplayLogger } from "@petplay/classes/logging.ts";

export const SHUTTER = "hands-frame-shutter";

/** Makes the sound playable in this worker. */
export async function registerShutter(): Promise<void> {
  try {
    const file = await Deno.readFile(new URL("./shutter.wav", import.meta.url));
    registerAudioCue(SHUTTER, decodeAudio(file, ".wav").slice(0, 4 * CUE_SAMPLE_RATE));
  } catch (error) {
    getPetplayLogger(["handsFrame"]).warning("no camera sound: {error}", { error: String(error) });
  }
}
