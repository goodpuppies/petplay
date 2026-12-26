/**
 * Pending VRChat TOFU trust prompts shown floating in front of the user
 * (see `peerTrustPromptOverlay.tsx`).
 *
 * `petplay/peers.ts` pushes `PEERSUPDATE` into `webxr`, which feeds this store. Only peers
 * currently in the same VRChat instance whose status is `pending` or `key_mismatch` appear here;
 * clicking Ignore dismisses that `(personId, fingerprint)` pair for this session so polling does
 * not re-open it.
 */
import { useSyncExternalStore } from "react";
import { TOASTER_CHANNEL } from "../toasterTypes.ts";
import { hasModListener } from "../mods/modMessages.ts";

export type PeerTrustPromptStatus = "pending" | "key_mismatch";

export type PeerTrustPromptItem = {
  actorId: string;
  personId: string;
  displayName: string;
  fingerprint: string;
  trust: PeerTrustPromptStatus;
  pinnedFingerprint?: string | null;
};

export type PeerUpdateEntry = {
  actorId: string;
  personId: string;
  displayName: string;
  fingerprint: string;
  inInstance: boolean;
  trust: "trusted" | "pending" | "key_mismatch" | "not_in_instance";
  pinnedFingerprint?: string | null;
};

export type PeerTrustPromptStore = {
  setPeers: (peers: readonly PeerUpdateEntry[]) => void;
  pushPrompt: (item: PeerTrustPromptItem) => void;
  dismiss: (personId: string, fingerprint: string) => void;
  remove: (personId: string) => void;
  clear: () => void;
  prompts: () => readonly PeerTrustPromptItem[];
  subscribe: (listener: () => void) => () => void;
};

function dismissKey(personId: string, fingerprint: string): string {
  return `${personId}:${fingerprint}`;
}

/** @param delayMs how long a new person waits before their prompt opens, asked for each. */
export function createPeerTrustPromptStore(delayMs: () => number = () => 0): PeerTrustPromptStore {
  /** Everyone to ask about, and those of them whose wait is over: only these are shown. */
  let waiting: PeerTrustPromptItem[] = [];
  let items: PeerTrustPromptItem[] = [];
  const due = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const dismissed = new Set<string>();
  const listeners = new Set<() => void>();
  const keyOf = (item: PeerTrustPromptItem) => dismissKey(item.personId, item.fingerprint);

  const refresh = () => {
    const next = waiting.filter((item) => due.has(keyOf(item)));
    // Avoid redundant re-renders when nothing changed.
    if (
      next.length === items.length &&
      next.every((n, i) =>
        n.actorId === items[i].actorId &&
        n.personId === items[i].personId &&
        n.displayName === items[i].displayName &&
        n.fingerprint === items[i].fingerprint &&
        n.trust === items[i].trust &&
        n.pinnedFingerprint === items[i].pinnedFingerprint
      )
    ) {
      return;
    }
    items = next;
    for (const listener of listeners) listener();
  };

  const setWaiting = (next: PeerTrustPromptItem[]) => {
    waiting = next;
    const keys = new Set(next.map(keyOf));
    for (const key of due) if (!keys.has(key)) due.delete(key);
    for (const [key, timer] of timers) {
      if (keys.has(key)) continue;
      clearTimeout(timer);
      timers.delete(key);
    }
    for (const key of keys) {
      if (due.has(key) || timers.has(key)) continue;
      const ms = delayMs();
      if (ms <= 0) {
        due.add(key);
        continue;
      }
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          due.add(key);
          refresh();
        }, ms),
      );
    }
    refresh();
  };

  return {
    setPeers(peers) {
      const next: PeerTrustPromptItem[] = [];
      for (const peer of peers) {
        if (!peer.inInstance) continue;
        if (peer.trust !== "pending" && peer.trust !== "key_mismatch") continue;
        if (dismissed.has(dismissKey(peer.personId, peer.fingerprint))) continue;
        next.push({
          actorId: peer.actorId,
          personId: peer.personId,
          displayName: peer.displayName,
          fingerprint: peer.fingerprint,
          trust: peer.trust,
          pinnedFingerprint: peer.pinnedFingerprint ?? null,
        });
      }
      setWaiting(next);
    },
    /** Opens at once. */
    pushPrompt(item) {
      dismissed.delete(keyOf(item));
      due.add(keyOf(item));
      setWaiting([...waiting.filter((i) => i.personId !== item.personId), item]);
    },
    dismiss(personId, fingerprint) {
      dismissed.add(dismissKey(personId, fingerprint));
      setWaiting(waiting.filter((i) => !dismissed.has(keyOf(i))));
    },
    remove(personId) {
      setWaiting(waiting.filter((i) => i.personId !== personId));
    },
    clear() {
      dismissed.clear();
      setWaiting([]);
    },
    prompts: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** With Toaster on, a notice with the name comes first (`classes/peerNotices.ts`). */
const NOTICE_LEAD_MS = 2_000;

export const peerTrustPromptStore = createPeerTrustPromptStore(() =>
  hasModListener(TOASTER_CHANNEL) ? NOTICE_LEAD_MS : 0
);

export function usePeerTrustPrompts(): readonly PeerTrustPromptItem[] {
  return useSyncExternalStore(
    peerTrustPromptStore.subscribe,
    peerTrustPromptStore.prompts,
    peerTrustPromptStore.prompts,
  );
}
