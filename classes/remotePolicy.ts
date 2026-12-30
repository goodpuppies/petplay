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
 *   Only what PetPlays send each other ({@link TRUSTED_ALLOWED_BY_ACTOR}, {@link TRUSTED_ALLOWED}):
 *   a new kind of message between PetPlays has to be added there. Trust is not permission to run
 *   code, and actors take many messages that amount to it (loading a mod, writing a file).
 * - With Run Friends' Code on (`classes/friendsCode.ts`) a trusted peer may message any actor,
 *   `EVALJS` included (`deno task peer <name> eval`), except for what is always local: trust and
 *   sharing administration (`LOCAL_ONLY_BY_ACTOR`), lifecycle and `HOTPATCH` (code patches go
 *   through `peers`' `PEERPATCH`), and what `webxr`, the renderer and `sceneActors` tell an app in
 *   the scene (`SCENE_INTERNAL`).
 *
 * Answers to this machine's own requests do not come by here (`Remote.ts`).
 */
import { friendsCodeAllowed } from "./friendsCode.ts";
import type { RemoteMessagePolicy } from "../submodules/stageforge/mod.ts";

const DISCOVERY_ALLOWED_BY_ACTOR: ReadonlyMap<string, ReadonlySet<string>> = new Map(Object.entries({
  peers: new Set(["CHALLENGE", "SHAREOFFER", "DIRECTOFFER"]),
  displayShare: new Set(["GUARDED"]),
  desktopSource: new Set(["GUARDED"]),
  desktopInput: new Set(["GUARDED"]),
  // Receives `GUARDED:<cb>` replies for its own outgoing guarded RPCs.
  householdDesktops: new Set(["GUARDED"]),
}));

/** From trusted peers, to any actor: apps have names of their own. */
const TRUSTED_ALLOWED: ReadonlySet<string> = new Set([
  // Contacts and their keepalive.
  "ADDCONTACT",
  "REMOVECONTACT",
  "PING",
  // Shared state, whose owner decides who may change what.
  "SHARED",
]);

/** From trusted peers. `peers` checks Run Friends' Code itself, to answer with the reason. */
const TRUSTED_ALLOWED_BY_ACTOR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "peers",
    new Set([
      "CHALLENGE",
      "SHAREOFFER",
      "DIRECTOFFER",
      "PEERABOUT",
      "PEERPROBE",
      "PEERLOG",
      "PEERPATCH",
      "PEERBUILDOFFER",
      "PEERBUILDDATA",
      "PEERBUILDCOMMIT",
      "PEERBUILDABORT",
    ]),
  ],
  // `GUARDED` carries a token, and has its own list of requests.
  ["displayShare", new Set(["GUARDED"])],
  ["desktopSource", new Set(["GUARDED"])],
  ["desktopInput", new Set(["GUARDED"])],
  ["householdDesktops", new Set(["GUARDED", "POSEUPDATE"])],
  ["instanceManager", new Set(["SYNC", "DIRECTORY"])],
  ["sceneActors", new Set(["DESCRIBEACTOR", "FETCHACTOR", "ACTORFAILED"])],
  // `classes/sharedScene/displayDelegate.ts`.
  [
    "displayDelegate",
    new Set([
      "DESCRIBE",
      "SUBSCRIBE",
      "UNSUBSCRIBE",
      "BEGIN_GRAB",
      "RENEW_GRAB",
      "UPDATE_GRAB",
      "END_GRAB",
      "POINTER",
      "ACQUIRE_CONTENT",
      "RELEASE_CONTENT",
    ]),
  ],
  ["displayReplica", new Set(["DISPLAY_STATE", "DISPLAY_POINTERS", "DISPLAY_CLOSED"])],
]);

/** Local-only admin methods that must never be invoked over any remote connection. */
const LOCAL_ONLY_BY_ACTOR: ReadonlyMap<string, ReadonlySet<string>> = new Map(Object.entries({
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
    // The instance the user is in, which Run Friends' Code is tied to.
    "ROOM",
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
}));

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
      LOCAL_ONLY_BY_ACTOR.get(actorName)?.has(baseType) ||
      REMOTE_DENIED.has(baseType) ||
      SCENE_INTERNAL.has(baseType) ||
      baseType.startsWith("__")
    ) {
      return false;
    }

    if (connection.tier === "discovery" || !connection.verified) {
      return DISCOVERY_ALLOWED_BY_ACTOR.get(actorName)?.has(baseType) === true;
    }

    return TRUSTED_ALLOWED.has(baseType) ||
      TRUSTED_ALLOWED_BY_ACTOR.get(actorName)?.has(baseType) === true ||
      friendsCodeAllowed();
  };
}
