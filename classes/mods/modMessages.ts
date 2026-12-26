/**
 * Messages from any actor to the code a mod loaded into this worker (`Mod.loadInto`), which has no
 * actor of its own to address: `MODMESSAGE` with a channel name and data (`modTargets.ts`).
 */
export type ModMessage = { channel: string; data: unknown };

/** Returns `false` when it did not take the message, so the sender can do something else with it. */
type Listener = (data: unknown) => boolean | void;

const listeners = new Map<string, Set<Listener>>();

/** Calls `listener` with every message sent to `channel` in this worker. Returns the removal. */
export function onModMessage(channel: string, listener: Listener): () => void {
  const set = listeners.get(channel) ?? new Set();
  set.add(listener);
  listeners.set(channel, set);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(channel) === set) listeners.delete(channel);
  };
}

export function hasModListener(channel: string): boolean {
  return listeners.has(channel);
}

/** Hands a message to this worker's listeners; whether any of them took it. */
export function deliverModMessage({ channel, data }: ModMessage): boolean {
  let taken = false;
  for (const listener of [...listeners.get(channel) ?? []]) {
    if (listener(data) !== false) taken = true;
  }
  return taken;
}
