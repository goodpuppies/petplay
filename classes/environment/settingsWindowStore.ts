/**
 * Open/closed state for the floating VR Settings Window (`settingsWindowOverlay.tsx`).
 * Toggled by the Settings tile on the wrist menu and closed by the window's Close (`×`) button.
 *
 * When the Settings UI runs in its own decoupled actor (`petplay/settingsUi.tsx`), `webxr`
 * registers an external handler via {@link setExternalSettingsHandler} so the wrist menu
 * transparently opens/closes the off-thread actor while `webxr` skips mounting the tree.
 */
import { useSyncExternalStore } from "react";

export type SettingsHeadPose = {
  position: [number, number, number];
  quaternion: [number, number, number, number];
};

let open = false;
let externalHandler: ((next: boolean) => void) | null = null;
let externalHeadPose: SettingsHeadPose | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function isExternalSettingsActive(): boolean {
  return externalHandler !== null;
}

export function setExternalSettingsHandler(handler: ((next: boolean) => void) | null): void {
  externalHandler = handler;
  emit();
}

export function setExternalSettingsHeadPose(pose: SettingsHeadPose | null): void {
  externalHeadPose = pose;
}

export function getExternalSettingsHeadPose(): SettingsHeadPose | null {
  return externalHeadPose;
}

export function isSettingsWindowOpen(): boolean {
  return open;
}

export function setSettingsWindowOpen(next: boolean): void {
  if (next === open) return;
  open = next;
  emit();
  externalHandler?.(next);
}

/** Updates local open state from a remote actor without echoing back to `externalHandler`. */
export function applyExternalSettingsOpen(next: boolean): void {
  if (next === open) return;
  open = next;
  emit();
}

export function toggleSettingsWindow(): void {
  setSettingsWindowOpen(!open);
}

export function useSettingsWindowOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
  );
}

export function useExternalSettingsActive(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => externalHandler !== null,
  );
}
