/**
 * What the HUD says while PetPlay meets the people in a room: that it is finding out who is there,
 * then each person's name. For someone not trusted yet this comes before the trust prompt
 * (`peerTrustPromptStore.ts` waits a little), so the prompt does not appear out of nowhere.
 */
import type { HudMessage } from "./hudMessageTypes.ts";

type Peer = {
  actorId: string;
  displayName: string;
  trust: "trusted" | "pending" | "key_mismatch" | "not_in_instance";
};

export type PeerNoticeSink = {
  show: (message: HudMessage) => void;
  hide: (id: string) => void;
};

const SEARCH_ID = "peer-search";
/** A handshake can take a few milliseconds; the notice of it stays long enough to read. */
const SEARCH_MIN_MS = 1_500;

const noticeId = (actorId: string) => `peer-${actorId}`;

/** Also what the trust prompt shows once accepted, so the two are one notice. */
export function connectedNotice(peer: Pick<Peer, "actorId" | "displayName">): HudMessage {
  return { id: noticeId(peer.actorId), icon: "🤝", text: `${peer.displayName} connected` };
}

function noticeFor(peer: Peer): HudMessage | null {
  switch (peer.trust) {
    case "trusted":
      return connectedNotice(peer);
    case "pending":
      return {
        id: noticeId(peer.actorId),
        icon: "🔐",
        text: `${peer.displayName} wants to connect`,
        seconds: 8,
      };
    case "key_mismatch":
      return {
        id: noticeId(peer.actorId),
        kind: "warning",
        text: `${peer.displayName}'s PetPlay ID has changed`,
        seconds: 12,
      };
    default:
      // They say they are someone who is not in the room (yet).
      return null;
  }
}

export class PeerNotices {
  private readonly announced = new Map<string, { trust: Peer["trust"]; displayName: string }>();
  private readonly searching = new Set<string>();
  private readonly searched = new Set<string>();
  private searchShownAt: number | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly sink: PeerNoticeSink) {}

  /** A handshake with another PetPlay begins; only the first with each is worth telling. */
  searchStarted(actorId: string): void {
    if (this.searched.has(actorId)) return;
    this.searched.add(actorId);
    this.searching.add(actorId);
    if (this.hideTimer != null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    if (this.searchShownAt != null) return;
    this.searchShownAt = Date.now();
    this.sink.show({ id: SEARCH_ID, icon: "📡", text: "Found another PetPlay", progress: null });
  }

  searchEnded(actorId: string): void {
    if (!this.searching.delete(actorId) || this.searching.size > 0) return;
    if (this.searchShownAt == null) return;
    const left = this.searchShownAt + SEARCH_MIN_MS - Date.now();
    this.hideTimer = setTimeout(() => this.endSearch(), Math.max(0, left));
  }

  /** Tells what is new about the people in the room. Call it after every change. */
  update(peers: Iterable<Peer>): void {
    for (const peer of peers) {
      if (this.announced.get(peer.actorId)?.trust === peer.trust) continue;
      const notice = noticeFor(peer);
      if (!notice) continue;
      this.announced.set(peer.actorId, { trust: peer.trust, displayName: peer.displayName });
      this.sink.show(notice);
    }
  }

  left(actorId: string): void {
    this.searched.delete(actorId);
    this.searchEnded(actorId);
    const peer = this.announced.get(actorId);
    if (!peer) return;
    this.announced.delete(actorId);
    this.sink.show({ id: noticeId(actorId), icon: "👋", text: `${peer.displayName} left` });
  }

  /** Another room, or none: everyone in the next one is new. */
  reset(): void {
    this.announced.clear();
    this.searching.clear();
    this.searched.clear();
    this.endSearch();
  }

  private endSearch(): void {
    if (this.hideTimer != null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    if (this.searchShownAt == null) return;
    this.searchShownAt = null;
    this.sink.hide(SEARCH_ID);
  }
}
