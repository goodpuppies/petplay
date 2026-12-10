/**
 * A list that components add entries to while they are mounted: PetPlay's own UI reads it, and a
 * mod contributes to it from a component (`useContribution`), so unmounting the mod (disabling
 * it) removes its entries again.
 *
 * Module state, so one registry per isolate: entries reach the UI in the worker they were
 * contributed in (`webxr` for the wrist menu, the settings UI actor for the settings window).
 */
import { useEffect, useSyncExternalStore } from "react";

export type Registry<T extends { id: string }> = {
  /** Current entries, in the order they were first contributed. */
  get(): readonly T[];
  subscribe(listener: () => void): () => void;
  /** Adds `entry`, or replaces the entry with its id. Returns the removal. */
  set(entry: T): () => void;
  /** Re-renders on change. */
  use(): readonly T[];
  /** Contributes `entry` while the calling component is mounted; `null` contributes nothing. */
  useContribution(entry: T | null): void;
};

export function createRegistry<T extends { id: string }>(): Registry<T> {
  const entries = new Map<string, T>();
  const listeners = new Set<() => void>();
  let snapshot: readonly T[] = [];
  const emit = () => {
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };
  const remove = (id: string, entry: T) => {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    emit();
  };
  const set = (entry: T) => {
    if (entries.get(entry.id) !== entry) {
      entries.set(entry.id, entry);
      emit();
    }
    return () => remove(entry.id, entry);
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const get = () => snapshot;
  return {
    get,
    subscribe,
    set,
    use: () => useSyncExternalStore(subscribe, get, get),
    useContribution(entry) {
      // Replaced in place on change, so an entry keeps its position; removed on unmount or when
      // the id changes.
      const id = entry?.id ?? null;
      useEffect(() => {
        if (entry != null) set(entry);
      }, [entry]);
      useEffect(() => {
        if (id == null) return;
        return () => {
          if (!entries.delete(id)) return;
          emit();
        };
      }, [id]);
    },
  };
}

/**
 * Merges contributed entries into an ordered list of PetPlay's own: an entry with `after` goes
 * right after the entry with that id (or after earlier contributions placed there), the rest at
 * the end.
 */
export function placeAfter<T extends { id: string }>(
  core: readonly T[],
  contributed: readonly (T & { after?: string })[],
): T[] {
  const out = [...core];
  const anchorOf = new Map<string, string>();
  for (const entry of contributed) {
    const anchor = entry.after == null ? -1 : out.findIndex((e) => e.id === entry.after);
    if (anchor < 0) {
      out.push(entry);
      continue;
    }
    let at = anchor + 1;
    while (at < out.length && anchorOf.get(out[at].id) === entry.after) at++;
    out.splice(at, 0, entry);
    anchorOf.set(entry.id, entry.after!);
  }
  return out;
}
