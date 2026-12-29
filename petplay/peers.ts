/**
 * Peer discovery + TOFU identity actor (`peers`): finds other PetPlay users in the same room of
 * some platform and decides whom to trust.
 *
 * A presence source tells it the user's room and who is in it (`ROOM`; for VRChat the VRChat mod's
 * `mods/system/vrc/vrchatPresence.ts`, which reads VRChat's log). It joins the hashed Stageforge topic for
 * that room (`roomTopic`; `vrc-inst-<sha256>` for VRChat), runs a mutual ML-DSA-65
 * challenge-response handshake (`v4`) over iroh (bound to the `X25519MLKEM768` TLS channel binding)
 * with every `peers@*` actor on that topic, and evaluates each peer against:
 *   1. Live room membership, from the presence source.
 *   2. The local TOFU trust store (`vrc-trust.json`, mapping `vrchat:usr_… -> ML-DSA-65 public
 *      key`).
 *
 * People are keyed by platform and id (`personId`: `vrchat:usr_…`). When the presence source
 * leaves (the VRChat mod is off), the room is forgotten and room-based discovery stops.
 */
import { type ActorId, actorState, type Message, PostMan, resolveActorId, System } from "../submodules/stageforge/mod.ts";
import type { IrohEndpoint } from "../classes/irohCarrier.ts";
import {
  roomPreimageProof,
  keyFingerprint,
  loadOrCreateIdentity,
  type LocalIdentity,
  randomNonce,
  signChallenge,
  type TrustEvaluation,
  type TrustedPeerRecord,
  verifyChallenge,
  verifyRoomPreimageProof,
  personId as makePersonId,
  platformIdOf,
  roomTopic,
  roomTopicKey,
  PeerTrustStore,
} from "../classes/peerIdentity.ts";
import {
  type PeerPatchActorResult,
  type PeerPatchReply,
  type PeerPatchRequest,
  resolvePatchModules,
  summarizePeerPatch,
} from "../classes/peerPatch.ts";
import {
  type PeerProbe,
  type PeerProbeReply,
  type ProbeSharedDisplay,
  type ProbeViewedDisplay,
  recentLogErrors,
  recentLogLines,
} from "../classes/peerProbe.ts";
import { type BuildInfo, getBuildInfo } from "../classes/buildInfo.ts";
import {
  type PeerBuildOffer,
  type PeerBuildPiece,
  type PeerBuildPlan,
  PeerBuildReceiver,
} from "../classes/peerBuild.ts";
import { hideHudMessage, showHudMessage } from "../classes/toaster.ts";
import { PeerNotices } from "../classes/peerNotices.ts";
import { requestProcessRestart } from "../classes/processExitRequest.ts";
import { UPDATE_NOTICE_ID } from "../classes/updateNotices.ts";
import { getSettingsPath, parseSettings } from "../classes/settings.ts";
import {
  askFriendsCode,
  FRIENDS_CODE_OFF,
  setFriendsCodeInstance,
} from "../classes/friendsCode.ts";
import type { IrohConnectionInfo } from "../classes/irohCarrier.ts";
import { type PeerAbout, type PeerGps, readPeerAbout } from "../classes/peerAbout.ts";
import { type PeerLink, peerLinkState, type PeerRoute } from "../classes/peerLinks.ts";

/** Someone in the room, keyed by person id (`<platform>:<id>`). */
type RoomPerson = { userId: string; displayName: string };

export const PEERS_ACTOR_NAME = "peers";
const CHALLENGE_TIMEOUT_MS = 10_000;

export type PeerInfo = {
  actorId: ActorId;
  personId: string;
  displayName: string;
  publicKey: string;
  fingerprint: string;
  inInstance: boolean;
  trust: TrustEvaluation;
  pinnedFingerprint?: string | null;
  verifiedAt: string;
};

export type PeersConfig = {
  identityPath?: string;
  trustPath?: string;
};

/** `ROOM`, from a presence source: the room (instance) the user is in and who is in it. */
export type RoomUpdate = {
  /** `vrchat`; people's ids are that platform's (`usr_…`). */
  platform: string;
  roomId: string | null;
  worldName: string | null;
  self: { id: string; name: string } | null;
  people: { id: string; name: string }[];
};

type ChallengeRequest = {
  from: ActorId;
  nonce: string;
  instanceProof: string;
};

type ChallengeResponse = {
  actorId: ActorId;
  personId: string;
  displayName: string;
  publicKey: string;
  signature: string;
};

const state = actorState({
  name: PEERS_ACTOR_NAME,
  instanceId: null as string | null,
  worldName: null as string | null,
  instanceTopic: null as string | null,
  self: null as RoomPerson | null,
  players: [] as RoomPerson[],
  fingerprint: null as string | null,
  publicKey: null as string | null,
  peerCount: 0,
  trustedCount: 0,
});

/** The presence source that last sent `ROOM`; when it leaves, the room is forgotten. */
let roomSource: ActorId | null = null;
/** The current room's platform, and the people in it as `personId`s (`vrchat:usr_…`). */
let roomPlatform = "vrchat";
let roomPeople = new Set<string>();
let identity: LocalIdentity | null = null;
let identityLoading: { path: string | undefined; promise: Promise<LocalIdentity> } | null = null;
let trustStore: PeerTrustStore | null = null;
let identityPath: string | undefined;
let trustPath: string | undefined;
let currentTopic: string | null = null;
let currentTopicKey: string | null = null;
let topicGeneration = 0;
let webxrActor: ActorId | null = null;
let instanceManagerActor: ActorId | null = null;
let managerCreation: Promise<ActorId> | null = null;
function ensureInstanceManager(): Promise<ActorId> {
  return managerCreation ??= PostMan.create("./instanceManager.ts", import.meta.url).then(actor => {
    instanceManagerActor = resolveActorId(actor);
    return instanceManagerActor;
  }).catch(error => { managerCreation = null; throw error; });
}
let managerSync = Promise.resolve();
let managerContextKey = "";
function syncInstanceManager(): void {
  managerSync = managerSync.then(async () => {
    if (!instanceManagerActor) return;
    const admitted = [...peers.values()].filter(peer => linkWanted(peer) && connectedDirect.has(peer.actorId))
      .map(peer => receivedDirectOffers.get(peer.actorId)?.manager).filter((id): id is ActorId => typeof id === "string").sort();
    const key = JSON.stringify([instanceManagerActor, state.instanceId, admitted]);
    if (key !== managerContextKey) await PostMan.PostMessage({ target: instanceManagerActor, type: "SET_CONTEXT", payload: { instanceId: state.instanceId, peers: admitted } }, true);
    managerContextKey = key;
    // Remote refresh must never block subsequent local membership removals.
    void PostMan.PostMessage({ target: instanceManagerActor, type: "REFRESH", payload: null }, true)
      .catch(error => console.error("[peers] manager refresh:", error));
  }).catch(error => { managerContextKey = ""; console.error("[peers] manager context:", error); });
}
let displayShareActor: ActorId | null = null;
let householdDesktopsActor: ActorId | null = null;

type ShareOffer = {
  from: ActorId;
  personId: string;
  displayName: string;
  shareActor: ActorId;
  token: string;
};

type DirectOffer = {
  manager?: ActorId;
  from: ActorId;
  endpoint: IrohEndpoint;
  /** True once the sender has already allowlisted our direct endpoint id. */
  allowed?: boolean;
};

/** Verified peers discovered on the current instance topic, keyed by their remote actor id. */
const peers = new Map<ActorId, PeerInfo>();
/** Contacts currently being handshaken, to avoid duplicate parallel challenges. */
const handshaking = new Set<ActorId>();
const peerNotices = new PeerNotices({
  show: (message) => void showHudMessage(message),
  hide: (id) => void hideHudMessage(id),
});
/** Remote `peers` actor ids we have already sent our `SHAREOFFER` to in this instance. */
const grantedTo = new Set<ActorId>();
/** `SHAREOFFER`s received from remote peers, keyed by their `peers` actor id. */
const receivedOffers = new Map<ActorId, ShareOffer>();
/** Remote `displayShare` actors currently registered with our local `householdDesktops`. */
const activeSources = new Map<ActorId, ActorId>();
/**
 * The token each active source was registered with. A peer that re-grants (after a key replace or
 * an untrust/trust) sends a new token for the same `displayShare`; it has to reach
 * `householdDesktops` too, or every request keeps failing with the revoked one.
 */
const activeProofs = new Map<ActorId, string>();
/** How long a `SHAREOFFER` may take to be acknowledged before it is retried. */
const SHAREOFFER_TIMEOUT_MS = 10_000;
/** Wait before resending a `SHAREOFFER` that failed (route not up yet, peer actor restarting). */
const SHAREOFFER_RETRY_MS = 5_000;
const shareOfferRetries = new Map<ActorId, ReturnType<typeof setTimeout>>();
/** Whether we have sent our direct endpoint offer to a trusted peer (`true` = with `allowed: true`). */
const directOfferSent = new Map<ActorId, { endpoint: string; allowed: boolean }>();
/** Our direct endpoint id at the last upgrade; it changes when networking restarts (new carrier). */
let lastDirectEndpointId: string | null = null;
/** How long a `DIRECTOFFER` may take to be acknowledged before it counts as lost. */
const DIRECTOFFER_TIMEOUT_MS = 10_000;
/**
 * How often trusted peers without a direct connection are upgraded again. Covers offers lost in
 * transit, failed dials and our own networking restarts, none of which anything else re-triggers.
 */
const DIRECT_SWEEP_MS = 5_000;
let directSweep: ReturnType<typeof setInterval> | null = null;
/** Direct endpoint offers received from remote peers, keyed by their `peers` actor id. */
const receivedDirectOffers = new Map<ActorId, DirectOffer>();
/** Remote direct iroh endpoint ids allowlisted for each peer, so we can revoke on untrust. */
const directPeerIds = new Map<ActorId, string>();
/** Peers whose direct P2P upgrade has been dialed from this side. */
const upgradedDirect = new Set<ActorId>();
const connectedDirect = new Set<ActorId>();
/** In-flight direct-connection PQ channel-binding verifications (`actorId|channelBinding`). */
const verifyingDirect = new Set<string>();
/** What linked PetPlays said about themselves, and when they were last asked. */
const abouts = new Map<ActorId, { about: PeerAbout | null; askedAt: number }>();
/** An avatar change shows up within this, while the instance menu is open. */
const ABOUT_REFRESH_MS = 5_000;
/** An identity check that failed (nothing else would start it again) is retried after this. */
const HANDSHAKE_RETRY_MS = 2_000;
const HANDSHAKE_TRIES = 5;
/** A question that got no answer is asked again after this: they may still be checking the link. */
const ABOUT_RETRY_MS = 1_000;
const ABOUT_TRIES = 10;
/**
 * People (`personId`) the user disconnected from: still trusted, but not linked to or shared with
 * until `CONNECTPEER`, or another room.
 */
const disconnected = new Set<string>();
/** The room they were disconnected in: restarting VRChat and coming back to it changes nothing. */
let disconnectedIn: string | null = null;

/** Whether to be linked to and share with this peer. */
function linkWanted(peer: PeerInfo): boolean {
  return peer.trust === "trusted" && peer.inInstance && !disconnected.has(peer.personId);
}

/**
 * Verifies a `"direct"` connection's TLS channel binding against `peer`'s pinned ML-DSA-65 key.
 * Skips the extra round-trip automatically when the transport itself is PQ-authenticated
 * (`remoteInfo.verified === true`, e.g. once upstream iroh moves `EndpointId` off Ed25519).
 */
async function verifyDirectConnection(peer: PeerInfo): Promise<boolean> {
  const instanceId = state.instanceId;
  if (!currentTopic || !instanceId) return false;
  const remoteInfo = await PostMan.PostMessage({
    target: System,
    type: "REMOTE_PEER_INFO",
    payload: { actorId: peer.actorId },
  }, true) as {
    peerId: string | null;
    tier: string;
    channelBinding?: string | null;
    verified?: boolean;
  } | null;
  if (!remoteInfo || remoteInfo.tier !== "direct") return false;
  if (remoteInfo.verified) return true;
  const channelBinding = remoteInfo.channelBinding;
  if (!channelBinding) return false;

  const key = `${peer.actorId}|${channelBinding}`;
  if (verifyingDirect.has(key)) return true;
  verifyingDirect.add(key);
  try {
    const nonce = randomNonce();
    const instanceProof = await roomPreimageProof({
      roomId: instanceId,
      from: state.id,
      to: peer.actorId,
      nonce,
    });
    const reply = await Promise.race([
      PostMan.PostMessage({
        target: peer.actorId,
        type: "CHALLENGE",
        payload: { from: state.id, nonce, instanceProof } satisfies ChallengeRequest,
      }, true) as Promise<ChallengeResponse | null>,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("direct challenge timeout")), CHALLENGE_TIMEOUT_MS)
      ),
    ]);
    if (
      !reply ||
      reply.actorId !== peer.actorId ||
      reply.personId !== peer.personId ||
      reply.publicKey !== peer.publicKey ||
      typeof reply.signature !== "string"
    ) {
      console.warn(`[peers] direct PQ verification rejected mismatched identity from ${peer.actorId}`);
      return false;
    }
    let verifiedBinding = channelBinding;
    let verifiedPeerId = remoteInfo.peerId ?? undefined;
    let ok = await verifyChallenge({
      publicKey: peer.publicKey,
      signature: reply.signature,
      actorId: reply.actorId,
      personId: reply.personId,
      roomId: instanceId,
      nonce,
      channelBinding: verifiedBinding,
    });
    // Simultaneous-dial glare: if the active direct route switched to the peer's incoming direct
    // connection between REMOTE_PEER_INFO and CHALLENGE send, verify against the new active
    // connection's local TLS channel binding (still locally exported, never from the wire).
    if (!ok) {
      const currentInfo = await PostMan.PostMessage({
        target: System,
        type: "REMOTE_PEER_INFO",
        payload: { actorId: peer.actorId },
      }, true) as {
        peerId: string | null;
        tier: string;
        channelBinding?: string | null;
        verified?: boolean;
      } | null;
      if (
        currentInfo?.tier === "direct" &&
        currentInfo.channelBinding &&
        currentInfo.channelBinding !== verifiedBinding
      ) {
        ok = await verifyChallenge({
          publicKey: peer.publicKey,
          signature: reply.signature,
          actorId: reply.actorId,
          personId: reply.personId,
          roomId: instanceId,
          nonce,
          channelBinding: currentInfo.channelBinding,
        });
        if (ok) {
          verifiedBinding = currentInfo.channelBinding;
          verifiedPeerId = currentInfo.peerId ?? undefined;
        }
      }
    }
    if (!ok) {
      console.warn(`[peers] direct PQ channel-binding verification failed for ${peer.actorId}`);
      return false;
    }
    await PostMan.PostMessage({
      target: System,
      type: "VERIFY_DIRECT",
      payload: { peerId: verifiedPeerId, channelBinding: verifiedBinding },
    }, true);
    return true;
  } catch (error) {
    console.warn(`[peers] direct PQ verification failed for ${peer.actorId}:`, error);
    return false;
  } finally {
    verifyingDirect.delete(key);
  }
}

function pushPeersToWebXr(): void {
  if (!webxrActor) return;
  PostMan.PostMessage({
    target: webxrActor,
    type: "PEERSUPDATE",
    payload: { peers: [...peers.values()] },
  });
}

async function grantPeerSharing(peer: PeerInfo): Promise<void> {
  if (!displayShareActor || !state.self || grantedTo.has(peer.actorId)) return;
  if (peer.actorId.startsWith("peers@sim-")) return;
  grantedTo.add(peer.actorId);
  try {
    const grant = await PostMan.PostMessage({
      target: displayShareActor,
      type: "GRANTPEER",
      payload: { peerKey: peer.personId },
    }, true) as { shareActor: ActorId; token: string };
    // Re-check trust after async hop.
    const current = peers.get(peer.actorId);
    if (!current || !linkWanted(current)) {
      grantedTo.delete(peer.actorId);
      PostMan.PostMessage({
        target: displayShareActor,
        type: "REVOKEPEER",
        payload: { peerKey: peer.personId },
      });
      return;
    }
    // Wait for the peer to acknowledge: right after (re)trust the route to their `peers` actor is
    // often not up yet, and a fire-and-forget offer lost then was never resent.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        PostMan.PostMessage({
          target: peer.actorId,
          type: "SHAREOFFER",
          payload: {
            from: state.id,
            personId: state.self.userId,
            displayName: state.self.displayName,
            shareActor: grant.shareActor,
            token: grant.token,
          } satisfies ShareOffer,
        }, true),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("SHAREOFFER not acknowledged")), SHAREOFFER_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    grantedTo.delete(peer.actorId);
    console.warn(`[peers] share offer to ${peer.actorId} failed, retrying:`, error);
    scheduleShareOfferRetry(peer.actorId);
  }
}

function scheduleShareOfferRetry(peerActorId: ActorId): void {
  if (shareOfferRetries.has(peerActorId)) return;
  shareOfferRetries.set(
    peerActorId,
    setTimeout(() => {
      shareOfferRetries.delete(peerActorId);
      const peer = peers.get(peerActorId);
      if (peer && linkWanted(peer)) void grantPeerSharing(peer);
    }, SHAREOFFER_RETRY_MS),
  );
}

/**
 * Sends our direct endpoint to a peer and waits for the acknowledgement. A lost offer forgets that
 * it was sent, so the next sweep sends it again; it used to be sent once and never again.
 */
async function sendDirectOffer(peerActorId: ActorId, myDirect: IrohEndpoint, allowed: boolean): Promise<void> {
  const record = { endpoint: myDirect.id, allowed };
  directOfferSent.set(peerActorId, record);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      PostMan.PostMessage({
        target: peerActorId,
        type: "DIRECTOFFER",
        payload: {
          from: state.id,
          endpoint: myDirect,
          manager: instanceManagerActor ?? undefined,
          allowed,
        } satisfies DirectOffer,
      }, true),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DIRECTOFFER not acknowledged")), DIRECTOFFER_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (directOfferSent.get(peerActorId) === record) directOfferSent.delete(peerActorId);
    console.warn(`[peers] direct offer to ${peerActorId} failed, will retry:`, error);
  } finally {
    clearTimeout(timer);
  }
}

/** Forgets every peer's direct link state on our side (their endpoints stay known). */
function resetDirectLinks(): void {
  directOfferSent.clear();
  upgradedDirect.clear();
  connectedDirect.clear();
  syncInstanceManager();
}

/** The first exchange with a peer's manager can fail while the route to it is still coming up. */
async function retryFailedManagers(): Promise<void> {
  if (!instanceManagerActor) return;
  const status = await PostMan.PostMessage({
    target: instanceManagerActor,
    type: "STATUS",
    payload: null,
  }, true) as { peers: { error: string | null }[] };
  if (status.peers.some((peer) => peer.error)) syncInstanceManager();
}

function sweepDirectLinks(): void {
  void retryFailedManagers().catch(() => {});
  for (const peer of peers.values()) {
    if (
      linkWanted(peer) && !peer.actorId.startsWith("peers@sim-") &&
      !connectedDirect.has(peer.actorId) && !upgradedDirect.has(peer.actorId)
    ) {
      // The sharing too: a link that fails its check takes that away.
      syncSharingForPeer(peer);
    }
  }
}

async function upgradePeerToDirect(peer: PeerInfo): Promise<void> {
  if (peer.actorId.startsWith("peers@sim-")) return;
  await ensureInstanceManager();
  let myDirect: IrohEndpoint | null = null;
  try {
    myDirect = await PostMan.PostMessage({
      target: System,
      type: "DIRECT_ENDPOINT",
      payload: null,
    }, true) as IrohEndpoint | null;
  } catch (error) {
    console.warn(`[peers] DIRECT_ENDPOINT failed:`, error);
    return;
  }
  if (!myDirect || typeof myDirect.id !== "string" || !myDirect.id) return;
  if (myDirect.id !== lastDirectEndpointId) {
    // Networking restarted: a new carrier, so a new endpoint with an empty allowlist. Every peer
    // has to learn the new endpoint and be allowed and dialed again.
    const changed = lastDirectEndpointId !== null;
    lastDirectEndpointId = myDirect.id;
    if (changed) {
      console.log(`[peers] direct endpoint changed; re-offering to trusted peers`);
      resetDirectLinks();
      sweepDirectLinks();
    }
  }

  // Re-check trust after async hop.
  const current = peers.get(peer.actorId);
  if (!current || !linkWanted(current)) return;

  const remoteOffer = receivedDirectOffers.get(peer.actorId);
  if (remoteOffer) {
    directPeerIds.set(peer.actorId, remoteOffer.endpoint.id);
    await PostMan.PostMessage({
      target: System,
      type: "ALLOW_DIRECT",
      payload: { peerId: remoteOffer.endpoint.id },
    }, true);
    if (!linkWanted(current)) return;

    // Once per endpoint of ours: tell the peer it is allowed to dial us there.
    const sent = directOfferSent.get(peer.actorId);
    if (!sent || sent.endpoint !== myDirect.id || !sent.allowed) {
      void sendDirectOffer(peer.actorId, myDirect, true);
    }

    if (remoteOffer.allowed === true && !upgradedDirect.has(peer.actorId)) {
      upgradedDirect.add(peer.actorId);
      const actors: ActorId[] = [peer.actorId];
      if (remoteOffer.manager) actors.push(remoteOffer.manager);
      const shareOffer = receivedOffers.get(peer.actorId);
      if (shareOffer) actors.push(shareOffer.shareActor);
      const notice = `direct-link-${peer.actorId}`;
      void showHudMessage({ id: notice, icon: "🔗", text: `Connecting to ${peer.displayName}`, progress: null });
      try {
        const directConn = await PostMan.PostMessage({
          target: System,
          type: "CONNECT_DIRECT",
          payload: { endpoint: remoteOffer.endpoint, actors },
        }, true) as {
          peerId: string | null;
          tier: string;
          channelBinding?: string | null;
          verified?: boolean;
        };
        const latest = peers.get(peer.actorId);
        if (!latest || !linkWanted(latest) ||
          // Their offer again, with the same endpoint, takes nothing away from this link.
          receivedDirectOffers.get(peer.actorId)?.endpoint.id !== remoteOffer.endpoint.id
        ) {
          revokePeerSharing(peer.actorId, peer.personId);
          return;
        }
        // When the transport itself is not PQ-authenticated (e.g. Ed25519 iroh EndpointId),
        // bind the new direct QUIC session to the peer's pinned ML-DSA-65 key before promoting it.
        if (!directConn?.verified) {
          const ok = await verifyDirectConnection(latest);
          if (!ok) {
            upgradedDirect.delete(peer.actorId);
            revokePeerSharing(peer.actorId, peer.personId, true);
            return;
          }
        }
        connectedDirect.add(peer.actorId);
        void learnAbout(peer.actorId);
        void showHudMessage({ id: notice, icon: "🔗", text: `Linked with ${peer.displayName}` });
        syncInstanceManager();
        // Send one message over the newly upgraded direct connection so the remote hub
        // upgrades our `state.id` route onto that direct connection too.
        PostMan.PostMessage({
          target: peer.actorId,
          type: "DIRECTOFFER",
          payload: {
            from: state.id,
            endpoint: myDirect,
            manager: instanceManagerActor ?? undefined,
            allowed: true,
          } satisfies DirectOffer,
        });
      } catch (error) {
        upgradedDirect.delete(peer.actorId);
        console.warn(`[peers] CONNECT_DIRECT failed for ${peer.personId}:`, error);
      } finally {
        if (!connectedDirect.has(peer.actorId)) void hideHudMessage(notice);
      }
    }
    return;
  }

  if (directOfferSent.get(peer.actorId)?.endpoint !== myDirect.id) {
    void sendDirectOffer(peer.actorId, myDirect, false);
  }
}

let cutting: Promise<void> = Promise.resolve();

/**
 * Ends what someone is watching. Streams run on share codes, so all of them stop and start again
 * with new ones, for those who still may; ours are out of the instance in the meantime.
 */
function cutOff(): void {
  const share = displayShareActor, scene = webxrActor;
  if (!share) return;
  const withhold = (on: boolean) =>
    scene
      ? PostMan.PostMessage({ target: scene, type: "WITHHOLD_SHARED", payload: on }, true)
      : undefined;
  cutting = cutting.then(async () => {
    try {
      await timeout(Promise.resolve(withhold(true)), 3000).catch(() => {});
      await timeout(
        PostMan.PostMessage({ target: share, type: "CUTFEEDS", payload: null }, true),
        15_000,
      );
    } catch (error) {
      console.error("[peers] could not stop what a peer was watching:", error);
    } finally {
      await timeout(Promise.resolve(withhold(false)), 3000).catch(() => {});
    }
  });
}

/** `cut`: they may no longer watch, rather than having left. */
function revokePeerSharing(peerActorId: ActorId, personId?: string, cut = false): void {
  const granted = grantedTo.delete(peerActorId);
  if (cut && (granted || connectedDirect.has(peerActorId))) cutOff();
  if (granted && displayShareActor && personId) {
    PostMan.PostMessage({
      target: displayShareActor,
      type: "REVOKEPEER",
      payload: { peerKey: personId },
    });
  }
  const retry = shareOfferRetries.get(peerActorId);
  if (retry) {
    clearTimeout(retry);
    shareOfferRetries.delete(peerActorId);
  }
  const sourceActor = activeSources.get(peerActorId);
  activeProofs.delete(peerActorId);
  if (sourceActor) {
    activeSources.delete(peerActorId);
    if (householdDesktopsActor) {
      PostMan.PostMessage({
        target: householdDesktopsActor,
        type: "REMOVEPEERSOURCE",
        payload: { source: sourceActor },
      });
    }
  }
  directOfferSent.delete(peerActorId);
  // Their offer is stale once trust is revoked; after re-trust we ask again (`allowed: false`).
  receivedDirectOffers.delete(peerActorId);
  upgradedDirect.delete(peerActorId);
  connectedDirect.delete(peerActorId);
  syncInstanceManager();
  const directPeerId = directPeerIds.get(peerActorId);
  if (directPeerId) {
    directPeerIds.delete(peerActorId);
    PostMan.PostMessage({
      target: System,
      type: "REVOKE_DIRECT",
      payload: { peerId: directPeerId },
    });
  }
}

function syncSharingForPeer(peer: PeerInfo): void {
  if (linkWanted(peer)) {
    void upgradePeerToDirect(peer);
    void grantPeerSharing(peer);
    const offer = receivedOffers.get(peer.actorId);
    if (
      offer && householdDesktopsActor &&
      (activeSources.get(peer.actorId) !== offer.shareActor ||
        activeProofs.get(peer.actorId) !== offer.token)
    ) {
      const previous = activeSources.get(peer.actorId);
      if (previous && previous !== offer.shareActor) {
        PostMan.PostMessage({
          target: householdDesktopsActor,
          type: "REMOVEPEERSOURCE",
          payload: { source: previous },
        });
      }
      activeSources.set(peer.actorId, offer.shareActor);
      activeProofs.set(peer.actorId, offer.token);
      PostMan.PostMessage({
        target: householdDesktopsActor,
        type: "ADDPEERSOURCE",
        payload: {
          source: offer.shareActor,
          proof: offer.token,
          label: peer.displayName,
        },
      });
    }
  } else {
    const cut = peer.trust !== "trusted" || disconnected.has(peer.personId);
    revokePeerSharing(peer.actorId, peer.personId, cut);
  }
}

function clearAllPeerSharing(): void {
  for (const [peerActorId, peer] of peers.entries()) {
    revokePeerSharing(peerActorId, peer.personId);
  }
  for (const directPeerId of directPeerIds.values()) {
    PostMan.PostMessage({
      target: System,
      type: "REVOKE_DIRECT",
      payload: { peerId: directPeerId },
    });
  }
  for (const sourceActor of activeSources.values()) {
    if (householdDesktopsActor) {
      PostMan.PostMessage({
        target: householdDesktopsActor,
        type: "REMOVEPEERSOURCE",
        payload: { source: sourceActor },
      });
    }
  }
  grantedTo.clear();
  receivedOffers.clear();
  activeSources.clear();
  activeProofs.clear();
  for (const retry of shareOfferRetries.values()) clearTimeout(retry);
  shareOfferRetries.clear();
  directOfferSent.clear();
  receivedDirectOffers.clear();
  directPeerIds.clear();
  upgradedDirect.clear();
  connectedDirect.clear();
  syncInstanceManager();
}

async function ensureInitialized(): Promise<{ identity: LocalIdentity; trustStore: PeerTrustStore }> {
  if (!identity) {
    const path = identityPath;
    if (!identityLoading || identityLoading.path !== path) identityLoading = { path, promise: loadOrCreateIdentity(path) };
    const loading = identityLoading;
    const loaded = await loading.promise;
    // CONFIGURE may change identity paths while startup is still loading the default file.
    if (identityLoading !== loading || identityPath !== path) return ensureInitialized();
    identity = loaded;
    state.publicKey = identity.publicKey;
    state.fingerprint = identity.fingerprint;
  }
  if (!trustStore) {
    trustStore = new PeerTrustStore(trustPath);
  }
  return { identity, trustStore };
}

function isPeersActor(actorId: ActorId): boolean {
  return actorId !== state.id && actorId.startsWith(`${PEERS_ACTOR_NAME}@`);
}

function syncCounts(): void {
  state.peerCount = peers.size;
  let trusted = 0;
  for (const peer of peers.values()) {
    if (peer.trust === "trusted") trusted++;
  }
  state.trustedCount = trusted;
  peerNotices.update(peers.values());
  pushPeersToWebXr();
  syncInstanceManager();
}

/**
 * `store.evaluate`, except that a person still pinned to their pre-ML-DSA key is re-pinned to the
 * new one (see `PeerTrustStore.upgradeLegacyPin`) instead of prompting "Key Changed". Not while
 * another peer in the room claims the same person with a different key: that is the impersonation
 * case the prompt exists for.
 */
function evaluatePeerTrust(
  store: PeerTrustStore,
  peer: Pick<PeerInfo, "actorId" | "personId" | "publicKey" | "fingerprint" | "displayName">,
  inInstance: boolean,
): TrustEvaluation {
  const trust = store.evaluate(peer.personId, peer.publicKey, inInstance);
  if (trust !== "key_mismatch") return trust;
  const contested = [...peers.values()].some((other) =>
    other.actorId !== peer.actorId && other.personId === peer.personId &&
    other.publicKey !== peer.publicKey
  );
  if (contested) return trust;
  if (
    !store.upgradeLegacyPin({
      userId: peer.personId,
      publicKey: peer.publicKey,
      fingerprint: peer.fingerprint,
      displayName: peer.displayName,
    })
  ) {
    return trust;
  }
  console.log(`[peers] ${peer.actorId}: re-pinned legacy Ed25519 key to ML-DSA-65`);
  if (webxrActor) {
    PostMan.PostMessage({
      target: webxrActor,
      type: "TOAST",
      payload: {
        title: "PetPlay ID updated",
        content: `${peer.displayName} moved to the new PetPlay ID format; still trusted.`,
        source: "Peers",
        tone: "info",
        timeoutMs: 8_000,
        hud: { icon: "🔐" },
      },
    });
  }
  return store.evaluate(peer.personId, peer.publicKey, inInstance);
}

function reevaluatePeers(): void {
  if (!trustStore) return;
  for (const peer of peers.values()) {
    const isSimulated = peer.actorId.startsWith("peers@sim-");
    const inInstance = isSimulated ? true : roomPeople.has(peer.personId);
    peer.inInstance = inInstance;
    peer.trust = evaluatePeerTrust(trustStore, peer, inInstance);
    peer.pinnedFingerprint = peer.trust === "key_mismatch"
      ? (trustStore.get(peer.personId)?.fingerprint ?? null)
      : null;
    if (peer.trust === "trusted") {
      trustStore.touch(peer.personId, peer.displayName);
    }
    syncSharingForPeer(peer);
  }
  syncCounts();
}

async function switchInstanceTopic(instanceId: string | null): Promise<void> {
  const gen = ++topicGeneration;
  const platform = roomPlatform;
  const nextTopic = instanceId ? await roomTopic(platform, instanceId) : null;
  const nextKey = instanceId ? await roomTopicKey(platform, instanceId) : null;
  if (gen !== topicGeneration) return;
  if (nextTopic === currentTopic) return;

  clearAllPeerSharing();
  if (instanceId && instanceId !== disconnectedIn) disconnected.clear();
  if (currentTopic) {
    PostMan.delTopic(currentTopic);
  }
  peers.clear();
  abouts.clear();
  handshaking.clear();
  peerNotices.reset();
  currentTopic = nextTopic;
  currentTopicKey = nextKey;
  state.instanceTopic = nextTopic;
  syncCounts();

  if (displayShareActor) {
    PostMan.PostMessage({
      target: displayShareActor,
      type: "SETINSTANCETOPIC",
      payload: { topic: nextTopic, key: nextKey },
    });
  }
  if (nextTopic) {
    PostMan.setTopic(nextTopic, nextKey ? { key: nextKey } : undefined);
    warmDirectEndpoint();
  }
}

/**
 * Starts the endpoint for direct links before a trusted person is found: it takes about 3.5 s,
 * which the first link used to wait for.
 */
function warmDirectEndpoint(): void {
  if (!trustStore?.list().length) return;
  void PostMan.PostMessage({ target: System, type: "DIRECT_ENDPOINT", payload: null }, true)
    // `upgradePeerToDirect` asks again, and reports it.
    .catch(() => {});
}

/** A new room from the presence source, or none (`null`: the source left). */
async function applyRoom(room: RoomUpdate | null): Promise<void> {
  await ensureInitialized();
  const prevInstanceId = state.instanceId;
  if (room) roomPlatform = room.platform;
  // Everyone is keyed by platform and id from here on (`state.self.userId` too).
  const toPlayer = (person: { id: string; name: string }): RoomPerson => ({
    userId: makePersonId(roomPlatform, person.id),
    displayName: person.name,
  });
  const players = (room?.people ?? []).map(toPlayer);
  const changed = JSON.stringify([state.self, state.worldName, state.instanceId, state.players]) !==
    JSON.stringify([room?.self ? toPlayer(room.self) : null, room?.worldName ?? null, room?.roomId ?? null, players]);

  state.self = room?.self ? toPlayer(room.self) : null;
  state.worldName = room?.worldName ?? null;
  state.instanceId = room?.roomId ?? null;
  state.players = players;
  roomPeople = new Set(players.map((player) => player.userId));

  if (state.instanceId !== prevInstanceId) {
    // First, so that nobody in the new instance has what was allowed in the last one.
    await setFriendsCodeInstance(state.instanceId);
    await switchInstanceTopic(state.instanceId);
  }
  if (changed) {
    reevaluatePeers();
  }
}

async function handshakePeer(remoteActorId: ActorId, attempt = 1): Promise<void> {
  if (!isPeersActor(remoteActorId) || handshaking.has(remoteActorId)) return;
  const topic = currentTopic;
  const instanceId = state.instanceId;
  if (!topic || !instanceId) return;

  handshaking.add(remoteActorId);
  if (attempt === 1) peerNotices.searchStarted(remoteActorId);
  let failed = false;
  try {
    const { trustStore: store } = await ensureInitialized();
    const remoteInfo = await PostMan.PostMessage({
      target: System,
      type: "REMOTE_PEER_INFO",
      payload: { actorId: remoteActorId },
    }, true) as {
      peerId: string | null;
      tier: string;
      channelBinding?: string | null;
      kex?: string | null;
    } | null;
    const channelBinding = remoteInfo?.channelBinding ?? undefined;
    const nonce = randomNonce();
    const instanceProof = await roomPreimageProof({
      roomId: instanceId,
      from: state.id,
      to: remoteActorId,
      nonce,
    });
    const reply = await Promise.race([
      PostMan.PostMessage({
        target: remoteActorId,
        type: "CHALLENGE",
        payload: { from: state.id, nonce, instanceProof } satisfies ChallengeRequest,
      }, true) as Promise<ChallengeResponse | null>,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("challenge timeout")), CHALLENGE_TIMEOUT_MS)
      ),
    ]);

    // If we switched instances while awaiting, ignore the stale reply.
    if (topic !== currentTopic || instanceId !== state.instanceId) return;
    if (
      !reply || reply.actorId !== remoteActorId || typeof reply.personId !== "string" ||
      typeof reply.publicKey !== "string" || typeof reply.signature !== "string"
    ) {
      return;
    }

    const ok = await verifyChallenge({
      publicKey: reply.publicKey,
      signature: reply.signature,
      actorId: reply.actorId,
      personId: reply.personId,
      roomId: instanceId,
      nonce,
      channelBinding,
    });
    if (!ok) {
      // Also when both sides dialed at once and the question went over the other connection.
      failed = true;
      console.warn(`[peers] invalid challenge signature from ${remoteActorId}`);
      return;
    }

    const fingerprint = await keyFingerprint(reply.publicKey);
    const inInstance = roomPeople.has(reply.personId);
    const trust = evaluatePeerTrust(store, {
      actorId: remoteActorId,
      personId: reply.personId,
      publicKey: reply.publicKey,
      fingerprint,
      displayName: reply.displayName || reply.personId,
    }, inInstance);
    const pinnedFingerprint = trust === "key_mismatch"
      ? (store.get(reply.personId)?.fingerprint ?? null)
      : null;
    if (trust === "trusted") {
      store.touch(reply.personId, reply.displayName);
    }

    const peerInfo: PeerInfo = {
      actorId: remoteActorId,
      personId: reply.personId,
      displayName: reply.displayName || reply.personId,
      publicKey: reply.publicKey,
      fingerprint,
      inInstance,
      trust,
      pinnedFingerprint,
      verifiedAt: new Date().toISOString(),
    };
    peers.set(remoteActorId, peerInfo);
    syncSharingForPeer(peerInfo);
    syncCounts();
  } catch (error) {
    failed = true;
    console.warn(`[peers] handshake with ${remoteActorId} failed:`, error);
  } finally {
    // Another room may have started its own check of them in the meantime.
    if (topic === currentTopic) {
      handshaking.delete(remoteActorId);
      peerNotices.searchEnded(remoteActorId);
    }
  }
  if (failed && attempt < HANDSHAKE_TRIES) {
    setTimeout(() => {
      if (topic === currentTopic && state.addressBook.has(remoteActorId) && !peers.has(remoteActorId)) {
        void handshakePeer(remoteActorId, attempt + 1);
      }
    }, HANDSHAKE_RETRY_MS);
  }
}

function getStatus() {
  return {
    actorId: state.id,
    self: state.self,
    worldName: state.worldName,
    instanceManager: instanceManagerActor,
    instanceId: state.instanceId,
    instanceTopic: state.instanceTopic,
    players: state.players,
    fingerprint: state.fingerprint,
    publicKey: state.publicKey,
    peers: [...peers.values()],
  };
}

export const api = {
  __INIT__: async () => {
    directSweep ??= setInterval(sweepDirectLinks, DIRECT_SWEEP_MS);
    await ensureInitialized();
    await ensureInstanceManager();
    // ASSIGNWEBXR can arrive while initialization is still constructing the manager.
    if (webxrActor) await PostMan.PostMessage({ target: webxrActor, type: "ASSIGN_INSTANCE_MANAGER", payload: instanceManagerActor }, true);
  },
  __SHUTDOWN__: (payload?: { reason?: string }) => {
    if (directSweep) clearInterval(directSweep);
    directSweep = null;
    clearAllPeerSharing();
    const manager = instanceManagerActor;
    instanceManagerActor = null;
    // During `process-exit`, `shutdownAll({ terminate: false })` already runs `__SHUTDOWN__`
    // on `instanceManager` and keeps in-process workers idle until `Deno.exit` (calling
    // `worker.terminate()` during native teardown segfaults on Linux ARM64).
    if (manager && payload?.reason !== "process-exit") void PostMan.shutdown(manager);
    if (displayShareActor) {
      PostMan.PostMessage({
        target: displayShareActor,
        type: "SETINSTANCETOPIC",
        payload: { topic: null },
      });
    }
    if (currentTopic) {
      PostMan.delTopic(currentTopic);
      currentTopic = null;
      currentTopicKey = null;
      state.instanceTopic = null;
    }
    peers.clear();
    handshaking.clear();
    syncCounts();
  },
  __HEALTH__: () => getStatus(),
  STATUS: () => getStatus(),
  ASSIGNWEBXR: async (actorId: ActorId | null) => {
    webxrActor = actorId;
    const manager = await ensureInstanceManager();
    if (actorId && webxrActor === actorId) await PostMan.PostMessage({ target: actorId, type: "ASSIGN_INSTANCE_MANAGER", payload: manager }, true);
    pushPeersToWebXr();
    return { webxrActor };
  },
  ASSIGNSHARING: (payload: {
    displayShare?: ActorId | null;
    householdDesktops?: ActorId | null;
  } | null) => {
    if (payload && "displayShare" in payload) {
      displayShareActor = payload.displayShare ?? null;
      if (displayShareActor && currentTopic) {
        PostMan.PostMessage({
          target: displayShareActor,
          type: "SETINSTANCETOPIC",
          payload: { topic: currentTopic, key: currentTopicKey },
        });
      }
    }
    if (payload && "householdDesktops" in payload) {
      householdDesktopsActor = payload.householdDesktops ?? null;
    }
    for (const peer of peers.values()) syncSharingForPeer(peer);
    return { displayShareActor, householdDesktopsActor };
  },
  SHAREOFFER: (offer: ShareOffer | null, message: Message) => {
    if (
      !offer || typeof offer.from !== "string" || typeof offer.shareActor !== "string" ||
      typeof offer.token !== "string" || !offer.token
    ) {
      return false;
    }
    if (message.address.fm && message.address.fm !== offer.from) {
      console.warn(`[peers] rejected spoofed SHAREOFFER claiming ${offer.from} from ${message.address.fm}`);
      return false;
    }
    receivedOffers.set(offer.from, offer);
    const peer = peers.get(offer.from);
    if (peer) {
      syncSharingForPeer(peer);
      // If we already upgraded this peer to direct P2P, attach their shareActor to that connection too.
      const directOffer = receivedDirectOffers.get(offer.from);
      if (peer.trust === "trusted" && upgradedDirect.has(offer.from) && directOffer) {
        void PostMan.PostMessage({
          target: System,
          type: "CONNECT_DIRECT",
          payload: { endpoint: directOffer.endpoint, actors: [offer.shareActor] },
        }, true).catch(() => {});
      }
    }
    return true;
  },
  DIRECTOFFER: (offer: DirectOffer | null, message: Message) => {
    if (
      !offer || typeof offer.from !== "string" || !offer.endpoint ||
      typeof offer.endpoint.id !== "string" || !offer.endpoint.id ||
      (offer.manager !== undefined && (typeof offer.manager !== "string" || !offer.manager.startsWith("instanceManager@")))
    ) {
      return false;
    }
    if (message.address.fm && message.address.fm !== offer.from) {
      console.warn(`[peers] rejected spoofed DIRECTOFFER claiming ${offer.from} from ${message.address.fm}`);
      return false;
    }
    const previous = receivedDirectOffers.get(offer.from);
    receivedDirectOffers.set(offer.from, offer);
    if (offer.manager !== previous?.manager) { upgradedDirect.delete(offer.from); connectedDirect.delete(offer.from); managerContextKey = ""; }
    if (previous && previous.endpoint.id !== offer.endpoint.id) {
      // Their networking restarted: the old endpoint is gone. Stop allowing it and dial the new one.
      upgradedDirect.delete(offer.from);
      connectedDirect.delete(offer.from);
      if (directPeerIds.get(offer.from) === previous.endpoint.id) {
        directPeerIds.delete(offer.from);
        PostMan.PostMessage({ target: System, type: "REVOKE_DIRECT", payload: { peerId: previous.endpoint.id } });
      }
      syncInstanceManager();
    }
    if (offer.allowed === false) {
      // `allowed: false` means they hold no offer from us (new to them, re-trusted, or restarted):
      // ours has to go out again even if we sent it before, and any link we think we have is gone.
      directOfferSent.delete(offer.from);
      upgradedDirect.delete(offer.from);
      connectedDirect.delete(offer.from);
    }
    const peer = peers.get(offer.from);
    if (peer && linkWanted(peer)) {
      void upgradePeerToDirect(peer);
      if (message._channelBinding) {
        void verifyDirectConnection(peer);
      }
      syncInstanceManager();
    }
    return true;
  },
  SIMULATEPEER: async (
    payload:
      | { displayName?: string; userId?: string; mismatch?: boolean; about?: PeerAbout }
      | null,
  ): Promise<PeerInfo> => {
    const { trustStore: store } = await ensureInitialized();
    const userId = makePersonId(
      roomPlatform,
      payload?.userId ?? "usr_00000000-0000-0000-0000-000000000001",
    );
    const displayName = payload?.displayName ?? "TestFriend";
    const actorId = `peers@sim-${crypto.randomUUID()}` as ActorId;
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const publicKey = btoa(String.fromCharCode(...rawKey))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fingerprint = await keyFingerprint(publicKey);
    let trust: TrustEvaluation = store.evaluate(userId, publicKey, true);
    let pinnedFingerprint: string | null = null;
    if (payload?.mismatch) {
      trust = "key_mismatch";
      pinnedFingerprint = store.get(userId)?.fingerprint ?? "a1b2-c3d4-e5f6";
    } else if (trust === "key_mismatch") {
      pinnedFingerprint = store.get(userId)?.fingerprint ?? null;
    }
    const info: PeerInfo = {
      actorId,
      personId: userId,
      displayName,
      publicKey,
      fingerprint,
      inInstance: true,
      trust,
      pinnedFingerprint,
      verifiedAt: new Date().toISOString(),
    };
    peers.set(actorId, info);
    if (payload?.about) abouts.set(actorId, { about: payload.about, askedAt: Infinity });
    syncCounts();
    return info;
  },
  CLEARSIMULATED: () => {
    let removed = 0;
    for (const id of [...peers.keys()]) {
      if (id.startsWith("peers@sim-")) {
        peers.delete(id);
        abouts.delete(id);
        peerNotices.left(id);
        removed++;
      }
    }
    syncCounts();
    return { removed };
  },
  CONFIGURE: async (cfg: PeersConfig | null) => {
    if (!cfg) return getStatus();
    if (cfg.identityPath !== undefined && cfg.identityPath !== identityPath) {
      identityPath = cfg.identityPath;
      identity = null;
    }
    if (cfg.trustPath !== undefined && cfg.trustPath !== trustPath) {
      trustPath = cfg.trustPath;
      trustStore = null;
    }
    await ensureInstanceManager();
    await ensureInitialized();
    return getStatus();
  },
  /** The user's room and who is in it, from a presence source (`mods/system/vrc/vrchatPresence.ts`). */
  ROOM: async (room: RoomUpdate, message: Message) => {
    if (typeof room?.platform !== "string" || !room.platform) throw new Error("ROOM needs a platform");
    const source = message.address.fm as ActorId;
    if (source !== roomSource) {
      roomSource = source;
      state.addressBook.add(source);
    }
    await applyRoom(room);
    return true;
  },
  LISTPEERS: (): PeerInfo[] => [...peers.values()],
  LISTTRUSTED: async (): Promise<TrustedPeerRecord[]> => {
    const { trustStore: store } = await ensureInitialized();
    return store.list();
  },
  TRUST: async (
    payload: { userId?: string; displayName?: string; actorId?: string; force?: boolean },
  ): Promise<TrustedPeerRecord> => {
    const { trustStore: store } = await ensureInitialized();
    // By actor, when two in the room claim to be the same person.
    const target = payload.actorId ? peers.get(payload.actorId as ActorId) : [...peers.values()].find((p) =>
      (payload.userId &&
        (p.personId === payload.userId || platformIdOf(p.personId) === payload.userId)) ||
      (payload.displayName &&
        p.displayName.toLowerCase() === payload.displayName.toLowerCase())
    );
    if (!target) {
      throw new Error(
        `no discovered peer matching ${payload.actorId ?? payload.userId ?? payload.displayName ?? "(none)"} in current instance`,
      );
    }
    const record = store.trust(
      {
        userId: target.personId,
        publicKey: target.publicKey,
        fingerprint: target.fingerprint,
        displayName: target.displayName,
      },
      { force: payload.force },
    );
    reevaluatePeers();
    return record;
  },
  UNTRUST: async (payload: { userId: string }): Promise<{ removed: boolean }> => {
    const { trustStore: store } = await ensureInitialized();
    const person = payload.userId.includes(":")
      ? payload.userId
      : makePersonId(roomPlatform, payload.userId);
    const removed = store.untrust(person);
    disconnected.delete(person);
    reevaluatePeers();
    return { removed };
  },
  /** Drops the link to someone and all sharing with them, and keeps them trusted. */
  DISCONNECTPEER: ({ personId }: { personId: string }): boolean => {
    const theirs = [...peers.values()].filter((peer) => peer.personId === personId);
    if (theirs.length === 0) return false;
    if (disconnectedIn !== state.instanceId) disconnected.clear();
    disconnectedIn = state.instanceId;
    disconnected.add(personId);
    for (const peer of theirs) syncSharingForPeer(peer);
    return true;
  },
  /** Links to someone disconnected with `DISCONNECTPEER` again. */
  CONNECTPEER: ({ personId }: { personId: string }): boolean => {
    if (!disconnected.delete(personId)) return false;
    for (const peer of peers.values()) if (peer.personId === personId) syncSharingForPeer(peer);
    return true;
  },
  /** How each peer is connected now, and how fast (`classes/peerLinks.ts`). */
  PEERLINKS: async (): Promise<PeerLink[]> => {
    const known = [...peers.values()];
    const [connections, routes] = await Promise.all([
      ask<IrohConnectionInfo[] | null>(System, "IROH_CONNECTIONS"),
      Promise.all(
        known.map((peer) => ask<PeerRoute>(System, "REMOTE_PEER_INFO", 3000, { actorId: peer.actorId })),
      ),
    ]);
    return known.map((peer, index) => {
      const link = peerLinkState({
        wanted: linkWanted(peer),
        disconnected: peer.trust === "trusted" && disconnected.has(peer.personId),
        route: routes[index]!,
      }, connections);
      if (link.state === "direct" || link.state === "relay") void refreshAbout(peer.actorId);
      return {
        actorId: peer.actorId,
        personId: peer.personId,
        shareActor: receivedOffers.get(peer.actorId)?.shareActor ?? null,
        about: abouts.get(peer.actorId)?.about ?? null,
        ...link,
      };
    });
  },
  /** A linked peer asks what this PetPlay is (`classes/peerAbout.ts`), for its instance menu. */
  PEERABOUT: async (_payload: unknown, message: Message): Promise<PeerAbout | null> => {
    const sender = peers.get(message.address.fm as ActorId);
    if (!sender || !linkWanted(sender)) return null;
    return { version: getBuildInfo().version, avatarGps: await ownAvatarGps() };
  },
  CHALLENGE: async (request: ChallengeRequest, message: Message): Promise<ChallengeResponse | null> => {
    const { identity: id } = await ensureInitialized();
    const instanceId = state.instanceId;
    if (
      !currentTopic || !instanceId || !state.self ||
      typeof request?.from !== "string" || !request.from ||
      typeof request?.nonce !== "string" || !request.nonce ||
      typeof request?.instanceProof !== "string" || !request.instanceProof
    ) {
      return null;
    }
    if (message.address.fm && message.address.fm !== request.from) {
      console.warn(
        `[peers] rejected spoofed CHALLENGE claiming ${request.from} from ${message.address.fm}`,
      );
      return null;
    }
    const knowsInstance = await verifyRoomPreimageProof({
      proof: request.instanceProof,
      roomId: instanceId,
      from: request.from,
      to: state.id,
      nonce: request.nonce,
    });
    if (!knowsInstance) {
      console.warn(`[peers] rejected CHALLENGE with invalid instance proof from ${request.from}`);
      return null;
    }
    const signature = await signChallenge(id, {
      actorId: state.id,
      personId: state.self.userId,
      roomId: instanceId,
      nonce: request.nonce,
      channelBinding: message._channelBinding,
    });
    // Also initiate our own challenge back if we haven't verified them yet, or verify an
    // incoming direct connection's TLS channel binding against their pinned ML-DSA-65 key.
    if (request.from && isPeersActor(request.from)) {
      const existing = peers.get(request.from);
      if (!existing) {
        void handshakePeer(request.from);
      } else if (linkWanted(existing) && message._channelBinding) {
        void verifyDirectConnection(existing);
      }
    }
    return {
      actorId: state.id,
      personId: state.self.userId,
      displayName: state.self.displayName,
      publicKey: id.publicKey,
      signature,
    };
  },
  ADDCONTACT: (contactId: ActorId) => {
    state.addressBook.add(contactId);
    if (isPeersActor(contactId)) {
      void handshakePeer(contactId);
    }
  },
  /**
   * A trusted peer's live code patch (`classes/peerPatch.ts`): applied to every local actor that
   * loaded the modules, while Run Friends' Code is on.
   */
  PEERPATCH: async (request: PeerPatchRequest | null, message: Message): Promise<PeerPatchReply> => {
    const sender = message.address.fm;
    const peer = sender ? peers.get(sender) : undefined;
    if (!peer || peer.trust !== "trusted") {
      console.warn(`[peerPatch] rejected a patch from untrusted ${sender ?? "unknown sender"}`);
      return { ok: false, error: "not a trusted peer" };
    }
    if (!await askFriendsCode()) {
      console.warn(`[peerPatch] ${peer.actorId} sent a patch; ${FRIENDS_CODE_OFF}`);
      return {
        ok: false,
        error: `${state.self?.displayName ?? "this peer"} has Run Friends' Code off`,
      };
    }
    let modules;
    try {
      modules = resolvePatchModules(request?.modules);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const paths = (request?.modules ?? []).map((m) => m.path).join(", ");
    console.log(`[peerPatch] ${peer.actorId} sent ${paths}`);
    const results = await hotPatchLocalActors(modules);
    console.log(`[peerPatch] ${peer.actorId}: ${summarizePeerPatch(results)}`);
    return {
      ok: true,
      patched: results.filter((r) => r.status === "patched").map((r) => r.actor),
      results,
    };
  },
  /**
   * A trusted peer's coop dev check (`deno task coop:verify`): a read-only snapshot of this
   * PetPlay, when Run Friends' Code is on (the same opt-in as live patches).
   */
  /** A trusted peer reads this PetPlay's log (dev pairing): the last `lines`, or those matching `grep`. */
  PEERLOG: async (request: { lines?: number; grep?: string } | null, message: Message) => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    return { ok: true, lines: recentLogLines(request?.lines ?? 200, request?.grep) };
  },
  /** Dev pairing: a trusted peer offers a whole build (classes/peerBuild.ts). */
  PEERBUILDOFFER: async (
    offer: PeerBuildOffer,
    message: Message,
  ): Promise<({ ok: true } & PeerBuildPlan) | { ok: false; error: string }> => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    if (!Deno.build.standalone) {
      return { ok: false, error: "this PetPlay runs from a checkout: pull the branch and restart" };
    }
    try {
      const plan = await peerBuilds.offer(offer);
      console.log(
        `[peerBuild] ${check.peer.actorId} offers ${offer.build.version}: ${
          (plan.fetchBytes / 1e6).toFixed(1)
        } MB to receive, ${(plan.reusedBytes / 1e6).toFixed(0)} MB reused`,
      );
      buildNotice("📦", `${check.peer.displayName} is sending a build: ${offer.build.version}`);
      return { ok: true, ...plan };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  PEERBUILDDATA: async (piece: PeerBuildPiece, message: Message) => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    try {
      return { ok: true, ...await peerBuilds.piece(piece) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  /** Verifies and installs the received build (classes/installer.ts), then restarts into it. */
  PEERBUILDCOMMIT: async (request: { id: string; restart?: boolean }, message: Message) => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    try {
      const { installFile } = await import("../classes/installer.ts");
      const result = await peerBuilds.commit(
        request.id,
        (staging, sha256, build: BuildInfo) =>
          installFile(staging, {
            expectedSha256: sha256,
            from: `peer ${check.peer.actorId} (${build.version})`,
          }),
      );
      console.log(`[peerBuild] ${result.notes.join("; ")}`);
      if (request.restart !== false) {
        buildNotice("✅", `Got ${result.installed?.version} from ${check.peer.displayName}`);
        // Reply first: the sender waits for this answer, and the restart drops the link.
        setTimeout(() => requestProcessRestart(`build from ${check.peer.actorId}`), 750);
      } else {
        buildNotice("✅", `${check.peer.displayName}'s build is installed: Settings → Install → RESTART`);
      }
      return { ok: true, result, restarting: request.restart !== false };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      buildNotice(null, `A peer build was not installed: ${text}`);
      return { ok: false, error: text };
    }
  },
  PEERBUILDABORT: async (request: { id?: string } | null, message: Message) => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    return { ok: true, aborted: peerBuilds.abort(request?.id) };
  },
  /**
   * Local only: a dev tool's call to one trusted peer (`deno task peer`, `peer-build`,
   * `coop:verify`), sent from this peers actor so the peer's trust checks see a trusted sender.
   * `peer` is part of a display name or an actor id.
   */
  PEERCALL: async (
    request: { peer: string; type: string; payload?: unknown; timeoutMs?: number },
  ): Promise<{ peer: string; actorId: ActorId; reply: unknown }> => {
    if (!PEER_CALLABLE.has(request?.type)) throw new Error(`PEERCALL cannot send ${request?.type}`);
    const matches = trustedInInstance().filter((info) =>
      info.actorId === request.peer ||
      info.displayName.toLowerCase().includes(String(request.peer ?? "").toLowerCase())
    );
    if (matches.length !== 1) {
      throw new Error(
        matches.length === 0
          ? `no trusted peer in this instance matches ${request.peer}`
          : `${request.peer} matches ${matches.map((m) => m.displayName).join(", ")}`,
      );
    }
    const info = matches[0]!;
    const reply = await timeout(
      PostMan.PostMessage(
        { target: info.actorId, type: request.type, payload: request.payload ?? null },
        true,
      ) as Promise<unknown>,
      request.timeoutMs ?? 60_000,
    );
    return { peer: info.displayName, actorId: info.actorId, reply };
  },
  PEERPROBE: async (_payload: unknown, message: Message): Promise<PeerProbeReply> => {
    const check = await devPairingSender(message);
    if ("error" in check) return { ok: false, error: check.error };
    return { ok: true, probe: await localProbe() };
  },
  /** Local only: probe this machine and every trusted peer in the instance (utils/coop-verify.ts). */
  SENDPEERPROBE: async (
    request: { peer?: string } | null,
  ): Promise<
    { local: PeerProbe; peers: Array<{ peer: string; actorId: ActorId; reply: PeerProbeReply }> }
  > => {
    const [local, replies] = await Promise.all([
      localProbe(),
      Promise.all(
        trustedInInstance(request?.peer).map(async (info) => {
          try {
            const reply = await timeout(
              PostMan.PostMessage(
                { target: info.actorId, type: "PEERPROBE", payload: null },
                true,
              ) as Promise<
                PeerProbeReply
              >,
              20_000,
            );
            return { peer: info.displayName, actorId: info.actorId, reply };
          } catch (error) {
            return {
              peer: info.displayName,
              actorId: info.actorId,
              reply: {
                ok: false as const,
                error: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }),
      ),
    ]);
    return { local, peers: replies };
  },
  /** Local only: send a code patch to every trusted peer in the instance (`utils/peer-patch.ts`). */
  SENDPEERPATCH: async (
    request: (PeerPatchRequest & { peer?: string }) | null,
  ): Promise<Array<{ peer: string; reply: PeerPatchReply }>> => {
    return await Promise.all(
      trustedInInstance(request?.peer).map(async (info) => {
        try {
          const reply = await timeout(
            PostMan.PostMessage({
              target: info.actorId,
              type: "PEERPATCH",
              payload: { modules: request?.modules ?? [], label: state.self?.displayName },
            }, true) as Promise<PeerPatchReply>,
            30_000,
          );
          return { peer: info.displayName, reply };
        } catch (error) {
          return {
            peer: info.displayName,
            reply: { ok: false, error: error instanceof Error ? error.message : String(error) },
          };
        }
      }),
    );
  },
  REMOVECONTACT: async (contactId: ActorId) => {
    state.addressBook.delete(contactId);
    if (contactId === roomSource) {
      // The presence source left (the VRChat mod is off): no room, so no room-based discovery.
      roomSource = null;
      await applyRoom(null);
    }
    peerNotices.left(contactId);
    const departed = peers.get(contactId);
    receivedOffers.delete(contactId);
    receivedDirectOffers.delete(contactId);
    if (departed) {
      revokePeerSharing(contactId, departed.personId);
      peers.delete(contactId);
      abouts.delete(contactId);
      syncCounts();
    }
  },
};

/** HOTPATCH every local TypeScript actor; ones that never loaded the modules answer `absent`. */
async function hotPatchLocalActors(
  modules: ReturnType<typeof resolvePatchModules>,
): Promise<PeerPatchActorResult[]> {
  const actors = await PostMan.PostMessage({ target: System, type: "INSPECT" }, true) as Array<
    { actorId: string; ownership?: string; actorname?: string }
  >;
  const local = actors.filter((a) =>
    a.ownership !== "external" && /\.tsx?$/.test(a.actorname ?? "")
  );
  return await Promise.all(local.map(async (a) => {
    const actor = a.actorId.slice(0, a.actorId.indexOf("@")) || a.actorId;
    try {
      const result = await timeout(
        PostMan.PostMessage({
          target: a.actorId as ActorId,
          type: "HOTPATCH",
          payload: { modules },
        }, true) as Promise<PeerPatchActorResult>,
        15_000,
      );
      return { ...result, actor };
    } catch (error) {
      return {
        actor,
        status: "error" as const,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }));
}

/** The latest trusted, in-instance record per VRChat user, optionally filtered by display name. */
function trustedInInstance(filter?: string): PeerInfo[] {
  const lower = filter?.toLowerCase();
  const latest = new Map<string, PeerInfo>();
  for (const info of peers.values()) {
    if (!linkWanted(info)) continue;
    if (lower && !info.displayName.toLowerCase().includes(lower)) continue;
    const prev = latest.get(info.personId);
    if (!prev || prev.verifiedAt < info.verifiedAt) latest.set(info.personId, info);
  }
  return [...latest.values()];
}

async function ask<T>(
  target: ActorId | typeof System,
  type: string,
  ms = 3000,
  payload: unknown = null,
): Promise<T | null> {
  try {
    return await timeout(
      PostMan.PostMessage({ target, type, payload }, true) as Promise<T>,
      ms,
    );
  } catch {
    return null;
  }
}

/** From the VRChat mod's OSC link (`mods/system/vrc/oscLink.ts`); null without it. */
async function ownAvatarGps(): Promise<PeerGps> {
  const link = await PostMan.find("vrchatLink").catch(() => null);
  if (!link) return null;
  return (await ask<{ avatarGps?: PeerGps }>(link, "__HEALTH__"))?.avatarGps ?? null;
}

/** Asks a newly linked peer about itself, so the instance menu has it when it opens. */
async function learnAbout(actorId: ActorId): Promise<void> {
  for (let attempt = 0; attempt < ABOUT_TRIES; attempt++) {
    const peer = peers.get(actorId);
    if (!peer || !linkWanted(peer)) return;
    await refreshAbout(actorId);
    if (abouts.get(actorId)?.about) return;
    await new Promise((resolve) => setTimeout(resolve, ABOUT_RETRY_MS));
  }
}

/** Asks a linked peer about itself again, if that was a while ago. */
async function refreshAbout(actorId: ActorId): Promise<void> {
  const known = abouts.get(actorId);
  const now = Date.now();
  if (known && now - known.askedAt < ABOUT_REFRESH_MS) return;
  const entry = { about: known?.about ?? null, askedAt: now };
  abouts.set(actorId, entry);
  try {
    const answer = await timeout(
      PostMan.PostMessage({ target: actorId, type: "PEERABOUT", payload: null }, true),
      ABOUT_REFRESH_MS,
    );
    entry.about = readPeerAbout(answer);
  } catch (error) {
    // From before `PEERABOUT`: it logs an error for each one, so it is asked only once.
    if (String(error).includes("Function not found")) {
      entry.about = { version: null, avatarGps: null };
      entry.askedAt = Infinity;
    }
    // Otherwise the link is still being checked, or slow: the next time may work.
  }
  if (!entry.about) entry.askedAt = Date.now() - ABOUT_REFRESH_MS + ABOUT_RETRY_MS;
}

/** This machine's side of a coop dev check (classes/peerProbe.ts). */
async function localProbe(): Promise<PeerProbe> {
  let settings;
  try {
    settings = parseSettings(Deno.readTextFileSync(getSettingsPath())).settings;
  } catch {
    settings = parseSettings("{}").settings;
  }
  const build = getBuildInfo();
  const [links, direct, sharing, viewing, inspected] = await Promise.all([
    ask<IrohConnectionInfo[] | null>(System, "IROH_CONNECTIONS"),
    ask<IrohEndpoint | null>(System, "DIRECT_ENDPOINT", 15_000),
    displayShareActor
      ? ask<{ shared?: ProbeSharedDisplay[] }>(displayShareActor, "HEALTH")
      : Promise.resolve(null),
    householdDesktopsActor
      ? ask<ProbeViewedDisplay[]>(householdDesktopsActor, "DESCRIBEPOSES")
      : Promise.resolve(null),
    ask<Array<{ actorId: string; actorname?: string; ownership?: string }>>(System, "INSPECT"),
  ]);
  return {
    at: Date.now(),
    displayName: state.self?.displayName ?? null,
    personId: state.self?.userId ?? null,
    build,
    updateChannel: settings.updateChannel ?? build.channel ?? "stable",
    acceptPeerPatches: await askFriendsCode(),
    directId: direct?.id ?? null,
    links,
    peers: [...peers.values()].map((p) => ({
      displayName: p.displayName,
      actorId: p.actorId,
      trust: p.trust,
      inInstance: p.inInstance,
    })),
    sharing: sharing ? { actor: displayShareActor, shared: sharing.shared ?? [] } : null,
    viewing,
    actors: (inspected ?? [])
      .filter((a) => a.ownership !== "external")
      // The id is `<name>@<uuid>`; actorname can be the module path the actor was added by.
      .map((a) => ({ name: a.actorId.split("@")[0]!, actorId: a.actorId })),
    logErrors: recentLogErrors(),
  };
}

/**
 * The trusted peer that sent the current message, when this machine accepts dev pairing
 * (Run Friends' Code on); otherwise the reason to refuse.
 */
async function devPairingSender(
  message: Message,
): Promise<{ peer: PeerInfo } | { error: string }> {
  const sender = message.address.fm;
  const peer = sender ? peers.get(sender) : undefined;
  if (!peer || peer.trust !== "trusted") return { error: "not a trusted peer" };
  if (!await askFriendsCode()) {
    return {
      error: `${state.self?.displayName ?? "this peer"} has Run Friends' Code off`,
    };
  }
  return { peer };
}

/** News of a peer's build; each piece takes the place of the one before it. */
function buildNotice(icon: string | null, text: string): void {
  void showHudMessage({
    id: UPDATE_NOTICE_ID,
    text,
    seconds: 10,
    ...(icon ? { icon } : { kind: "warning" }),
  });
}

const peerBuilds = new PeerBuildReceiver();

/** What a dev tool may ask a trusted peer through PEERCALL (all check trust on the peer's side). */
const PEER_CALLABLE = new Set([
  "PEERPROBE",
  "PEERLOG",
  "PEERPATCH",
  "PEERBUILDOFFER",
  "PEERBUILDDATA",
  "PEERBUILDCOMMIT",
  "PEERBUILDABORT",
]);

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

new PostMan(state, api);
