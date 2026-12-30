/**
 * Whether each mod is running, and why one is not (`MODSTATES`, from `modManager` through the
 * shell). Kept per worker for the Mods page, which is drawn in `webxr` or the settings UI actor.
 */
import { useSyncExternalStore } from "react";

export type ModState = {
  running: boolean;
  /** Why it is not running: it failed to start, or its actor stopped on its own. */
  error: string | null;
};

export type ModStates = Record<string, ModState>;

let states: ModStates = {};
let heard = false;
const listeners = new Set<() => void>();

export function setModStates(next: ModStates): void {
  states = next;
  heard = true;
  for (const listener of [...listeners]) listener();
}

export function getModStates(): ModStates {
  return states;
}

/** Whether the mods of this start have been through starting: what they add to the UI is there. */
export function modsStarted(): boolean {
  return heard;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useModStates(): ModStates {
  return useSyncExternalStore(subscribe, getModStates, getModStates);
}
