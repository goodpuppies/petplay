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

export function createPeerTrustPromptStore(): PeerTrustPromptStore {
  let items: PeerTrustPromptItem[] = [];
  const dismissed = new Set<string>();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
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
      emit();
    },
    pushPrompt(item) {
      dismissed.delete(dismissKey(item.personId, item.fingerprint));
      items = [...items.filter((i) => i.personId !== item.personId), item];
      emit();
    },
    dismiss(personId, fingerprint) {
      dismissed.add(dismissKey(personId, fingerprint));
      const before = items.length;
      items = items.filter((i) => !(i.personId === personId && i.fingerprint === fingerprint));
      if (items.length !== before) emit();
    },
    remove(personId) {
      const before = items.length;
      items = items.filter((i) => i.personId !== personId);
      if (items.length !== before) emit();
    },
    clear() {
      dismissed.clear();
      if (items.length === 0) return;
      items = [];
      emit();
    },
    prompts: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const peerTrustPromptStore = createPeerTrustPromptStore();

export function usePeerTrustPrompts(): readonly PeerTrustPromptItem[] {
  return useSyncExternalStore(
    peerTrustPromptStore.subscribe,
    peerTrustPromptStore.prompts,
    peerTrustPromptStore.prompts,
  );
}
