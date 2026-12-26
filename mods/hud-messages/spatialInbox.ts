/**
 * Spatial messages sent by other actors, as entries of `spatialMessages`. Moving one does not touch
 * the registry, so a position sent every frame does not re-render anything.
 */
import type { SpatialMessage, Vec3 } from "@petplay/classes/hudMessageTypes.ts";
import { spatialMessages } from "@petplay/classes/mods/contributions.ts";

type Entry = {
  position: Vec3;
  /** Everything but the position and the time, to see whether it changed. */
  look: string;
  remove: () => void;
  timer: ReturnType<typeof setTimeout> | null;
};

const entries = new Map<string, Entry>();

function isVec3(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

/** Whether it was a message that can be shown. */
export function showSpatial({ position, seconds, ...message }: SpatialMessage): boolean {
  if (typeof message.id !== "string" || typeof message.text !== "string" || !isVec3(position)) {
    return false;
  }
  const { id } = message;
  const look = JSON.stringify(message);
  let entry = entries.get(id);
  if (entry?.timer != null) clearTimeout(entry.timer);
  if (!entry) {
    entry = { position, look: "", remove: () => {}, timer: null };
    entries.set(id, entry);
  }
  entry.position = position;
  if (entry.look !== look) {
    const current = entry;
    entry.look = look;
    entry.remove = spatialMessages.set({ ...message, position: () => current.position });
  }
  entry.timer = seconds === undefined ? null : setTimeout(() => hideSpatial(id), seconds * 1000);
  return true;
}

export function hideSpatial(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  if (entry.timer != null) clearTimeout(entry.timer);
  entry.remove();
}

export function clearSpatial(): void {
  for (const id of [...entries.keys()]) hideSpatial(id);
}
