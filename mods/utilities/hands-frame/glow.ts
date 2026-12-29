/** How a button lights up when its work is done, and fades back. Pure: no scene, no clock. */
import { mixHexColor } from "@petplay/classes/environment/ui/motion.ts";
import { COLOR } from "@petplay/classes/environment/ui/tokens.ts";

const UP_MS = 220;
const DOWN_MS = 600;

/** From dark (0) to lit (1), `ms` later; turning around on the way does not jump. */
export function stepGlow(progress: number, lit: boolean, ms: number): number {
  return lit ? Math.min(1, progress + ms / UP_MS) : Math.max(0, progress - ms / DOWN_MS);
}

/** How much of the accent colour covers the button. */
export const glowOpacity = (progress: number): number => (1 - Math.cos(progress * Math.PI)) / 2;

/** What is on the button gets dark as the button gets bright, in steps that look even. */
export const glowInk = (progress: number): string =>
  mixHexColor(COLOR.ink, COLOR.onAccent, 1 - (1 - glowOpacity(progress)) ** 2.2);
