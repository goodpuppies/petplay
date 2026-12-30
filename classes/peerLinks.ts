/**
 * How this PetPlay is connected to each peer, as `peers` answers `PEERLINKS` (the VRChat mod's
 * instance menu shows it). Read from the link connections themselves, not from what `peers` meant to do.
 */
import type { IrohConnectionInfo } from "./irohCarrier.ts";
import type { PeerAbout } from "./peerAbout.ts";

export type PeerLinkState =
  /** Straight between the two machines. */
  | "direct"
  /** The trusted link, passed on by a relay. */
  | "relay"
  /** Trusted, and the link is being made. */
  | "connecting"
  /** Disconnected by the user (`DISCONNECTPEER`). */
  | "disconnected"
  /** Not trusted, or multiplayer is off. */
  | "none";

export type PeerLink = {
  actorId: string;
  personId: string;
  state: PeerLinkState;
  /** Round trip to them, over the discovery relay while there is no trusted link. */
  rttMs: number | null;
  /** Their `displayShare`, the `source` of what they share. */
  shareActor: string | null;
  /** What their PetPlay said about itself; null until it has. */
  about: PeerAbout | null;
};

/** `REMOTE_PEER_INFO`: the connection that carries an actor's messages now. */
export type PeerRoute = { peerId: string | null; tier: string } | null;

export function peerLinkState(
  peer: { wanted: boolean; disconnected: boolean; route: PeerRoute },
  connections: readonly Pick<IrohConnectionInfo, "conn" | "peer" | "tier" | "path">[] | null,
): Pick<PeerLink, "state" | "rttMs"> {
  const { route } = peer;
  const path = route == null
    ? null
    // A redial leaves the older connection open for a moment.
    : (connections ?? []).filter((c) => c.peer === route.peerId && c.tier === route.tier)
      .sort((a, b) => b.conn - a.conn).find((c) => c.path != null)?.path ?? null;
  const rttMs = path?.rttMs ?? null;
  if (peer.disconnected) return { state: "disconnected", rttMs: null };
  if (!peer.wanted || connections == null) return { state: "none", rttMs };
  if (route?.tier !== "direct" || path == null) return { state: "connecting", rttMs };
  return { state: path.path, rttMs };
}
