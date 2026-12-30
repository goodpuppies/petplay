/** How a button lights up when its work is done, and fades back. Pure: no scene, no clock. */
import { mixHexColor } from "@petplay/classes/environment/ui/motion.ts";
import { COLOR } from "@petplay/classes/environment/ui/tokens.ts";

const UP_MS = 300;
const DOWN_MS = 600;
/** A frame moves it no further than this: after a stutter it goes on from the colour it had. */
const MOST_MS = 17;

/** From dark (0) to lit (1), `ms` later; turning around on the way does not jump. */
export function stepGlow(progress: number, lit: boolean, ms: number): number {
  const step = Math.min(ms, MOST_MS);
  return lit ? Math.min(1, progress + step / UP_MS) : Math.max(0, progress - step / DOWN_MS);
}

/** How much of the accent colour covers the button. */
export const glowOpacity = (progress: number): number => (1 - Math.cos(progress * Math.PI)) / 2;

/** What is on the button gets dark as the button gets bright, in steps that look even. */
export const glowInk = (progress: number): string =>
  mixHexColor(COLOR.ink, COLOR.onAccent, 1 - (1 - glowOpacity(progress)) ** 2.2);
