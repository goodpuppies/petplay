/**
 * Remote message policy for PetPlay's Stageforge hub (`PostalService.setRemotePolicy`).
 *
 * Separates untrusted `"discovery"` connections (relay-only, before the user clicks Trust) from
 * upgraded `"direct"` P2P connections (established only after mutual Trust):
 *
 * - On `"discovery"` connections:
 *   Only discovery/auth messages are accepted (`CHALLENGE`, `SHAREOFFER`, `DIRECTOFFER` on
 *   `peers`; `GUARDED` on `displayShare` / `desktopSource` / `desktopInput` / `householdDesktops`).
 *   `EVALJS`, `HOTPATCH`, `SHUTDOWN*`, `HEALTH`, and all local control methods are rejected.
 * - On `"direct"` connections (trusted P2P peers):
 *   Shared P2P compute (`EVALJS`, actor messages, `GUARDED`, etc.) is allowed, while local-only
 *   trust/sharing admin methods on `peers` and `displayShare` remain local-only so a trusted
 *   peer cannot silently trust third parties or force-share unshared monitors.
 * - On every remote connection, `HOTPATCH` is rejected: code patches from peers go through
 *   `peers`' `PEERPATCH`, which checks the sender's trust and the `acceptPeerPatches` setting
 *   (`classes/peerPatch.ts`).
 * - What `webxr`, the renderer and `sceneActors` tell an app in the scene (`SCENE_INTERNAL`) is
 *   rejected too: copies of a shared app know the owner's address, to follow its shared state.
 * - `EVALJS` from a peer (`deno task peer <name> eval`) runs code in an actor, so even a trusted
 *   peer gets it only while this machine has Peer Code Patches on: the dev pairing opt-in.
 */
import { peerPatchesAccepted } from "./peerPatch.ts";
import type { RemoteMessagePolicy } from "../submodules/stageforge/mod.ts";

/** Remote code evaluation needs dev pairing on; re-read from settings at most every 2 s. */
const EVAL_TYPES: ReadonlySet<string> = new Set(["EVALJS"]);
let evalAllowed = { value: false, at: 0 };
function remoteEvalAllowed(): boolean {
  const now = Date.now();
  if (now - evalAllowed.at > 2_000) evalAllowed = { value: peerPatchesAccepted(), at: now };
  return evalAllowed.value;
}

const DISCOVERY_ALLOWED_BY_ACTOR: Record<string, ReadonlySet<string>> = {
  peers: new Set(["CHALLENGE", "SHAREOFFER", "DIRECTOFFER"]),
  displayShare: new Set(["GUARDED"]),
  desktopSource: new Set(["GUARDED"]),
  desktopInput: new Set(["GUARDED"]),
  // Receives `GUARDED:<cb>` replies for its own outgoing guarded RPCs.
  householdDesktops: new Set(["GUARDED"]),
};

/** Local-only admin methods that must never be invoked over any remote connection. */
const LOCAL_ONLY_BY_ACTOR: Record<string, ReadonlySet<string>> = {
  desktopSource: new Set(["ACQUIRE_INSTANCE_FEED", "RELEASE_INSTANCE_FEED", "RESETCAPTURE"]),
  webxr: new Set([
    "ASSIGN_INSTANCE_MANAGER",
    "INSTANCE_MANAGER",
    "WITHHOLD_SHARED",
    "ASSIGN_INSTANCE_SOURCE",
    "SHARED_SCENE_STATUS",
    "INSTANCE_OBJECTS",
    "GETSETTINGS",
    "SETSETTING",
    "SETPASSTHROUGHKEY",
    "TOAST",
    "CAPTURECHOICE",
    "MODMESSAGE",
  ]),
  sharedSceneFakePeer: new Set([
    "START",
    "MOVE",
    "HOLD",
    "RELEASE",
    "REPLACE",
    "LEAVE",
    "REJOIN",
    "STOP",
    "STATUS",
  ]),
  peers: new Set([
    "TRUST",
    "UNTRUST",
    "DISCONNECTPEER",
    "CONNECTPEER",
    "PEERLINKS",
    "CONFIGURE",
    "SIMULATEPEER",
    "CLEARSIMULATED",
    "ASSIGNSHARING",
    "ASSIGNWEBXR",
    "SENDPEERPATCH",
    "SENDPEERPROBE",
    "PEERCALL",
  ]),
  // A peer's sceneActors only asks for what is shared (`DESCRIBEACTOR`, `FETCHACTOR`).
  sceneActors: new Set([
    "SETUP",
    "RUN",
    "STOP",
    "TOGGLE",
    "OFFERAPP",
    "SHARE",
    "BRING",
    "DISMISS",
    "STATUS",
    "INSTANCE_OBJECTS",
  ]),
  instanceManager: new Set([
    "SET_CONTEXT",
    "ATTACH_CLIENT",
    "DETACH_CLIENT",
    "PUBLISH",
    "UNPUBLISH",
    "REFRESH",
    "STATUS",
  ]),
  // `INPUTTARGET` answers with the proof for someone else's computer.
  householdDesktops: new Set([
    "ADDPEERSOURCE",
    "REMOVEPEERSOURCE",
    "LIST",
    "SHOW",
    "RELEASE",
    "HOLDSOUND",
    "RELEASESOUND",
    "SETVOLUME",
    "SETPOSE",
    "INPUTTARGET",
  ]),
  displayShare: new Set([
    "SETUP",
    "GRANTPEER",
    "CUTFEEDS",
    "REVOKEPEER",
    "SETINSTANCETOPIC",
    "SETSHARED",
    "SHAREALL",
  ]),
};

/** Rejected for every actor over any remote connection (lifecycle & hot-reload internals). */
const REMOTE_DENIED: ReadonlySet<string> = new Set([
  "INIT",
  "SHUTDOWN",
  "SHUTDOWN_AND_CLOSE",
  "HOTPATCH",
  "HOTINFO",
  "SNAPSHOT",
  "RESTORE",
]);

/** For apps, whose names are their own. Their `START` counts once, so that needs no rule. */
const SCENE_INTERNAL: ReadonlySet<string> = new Set([
  "SETOWNER",
  "BRING",
  "SCENEHOST",
  "RAYFOCUS",
  "RAYINPUT",
  "WEBXRVIEWFRAMEACK",
  "FOLLOWRELEASED",
]);

function actorNameOf(actorId: string): string {
  const at = actorId.indexOf("@");
  return at >= 0 ? actorId.slice(0, at) : actorId;
}

function baseTypeOf(type: string): string {
  const colon = type.indexOf(":");
  return colon >= 0 ? type.slice(0, colon) : type;
}

export function petplayRemotePolicy(): RemoteMessagePolicy {
  return (message, connection) => {
    const to = typeof message.address?.to === "string" ? message.address.to : "";
    const actorName = actorNameOf(to);
    const baseType = baseTypeOf(message.type);

    if (
      LOCAL_ONLY_BY_ACTOR[actorName]?.has(baseType) ||
      REMOTE_DENIED.has(baseType) ||
      SCENE_INTERNAL.has(baseType) ||
      baseType.startsWith("__")
    ) {
      return false;
    }

    if (connection.tier === "discovery" || !connection.verified) {
      return DISCOVERY_ALLOWED_BY_ACTOR[actorName]?.has(baseType) === true;
    }

    if (EVAL_TYPES.has(baseType)) return remoteEvalAllowed();
    // Trusted `"direct"` P2P connection: allow shared compute (actor RPCs, etc.).
    return true;
  };
}
