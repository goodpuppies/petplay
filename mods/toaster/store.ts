/** What the mod's code in `webxr` shares: the settings, the notices and the sounds waiting to play. */
import type { MessageKind } from "@petplay/classes/toasterTypes.ts";
import { DEFAULT_CONFIG, type ToasterConfig } from "./config.ts";
import { Notices } from "./notices.ts";
import { cueFor } from "./sounds.ts";

export const notices = new Notices();

let config = DEFAULT_CONFIG;
const configListeners = new Set<() => void>();

export const getConfig = (): ToasterConfig => config;

export function setConfig(next: ToasterConfig): void {
  config = next;
  if (!next.hud) notices.clear();
  for (const listener of [...configListeners]) listener();
}

export function subscribeConfig(listener: () => void): () => void {
  configListeners.add(listener);
  return () => configListeners.delete(listener);
}

type Play = (cue: string) => void;
let play: Play | null = null;
let playedAt = -Infinity;
/** Messages that come together make one sound. */
const SOUND_GAP_MS = 90;

/** The mounted HUD plays the sounds: they come from where the notices are. */
export function setPlayer(player: Play | null): void {
  play = player;
}

export function playNoticeSound(kind: MessageKind, sound?: boolean | string): void {
  const now = performance.now();
  if (now - playedAt < SOUND_GAP_MS) return;
  playedAt = now;
  void cueFor(kind, sound).then((cue) => play?.(cue));
}
