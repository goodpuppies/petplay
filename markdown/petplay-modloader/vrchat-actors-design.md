# Moving VRChat's world origin and multiplayer into the mod

Status: proposal, 2026-12-10. Steps 1–5 of the [order](#order) are done and tested in the synthetic VR lab with VRChat; step 6 too, apart from one cosmetic rename (2026-12-11, see [Part B](#part-b-multiplayer)). Follows [vrchat-as-a-mod.md](vrchat-as-a-mod.md) step 1 (the UI) and
the mod handle in [README.md](README.md#what-a-mod-is).

Step 1 moved VRChat's settings pages into `mods/system/vrc/`. The parts that do the work are still in the
core. This proposal moves the next two, which matter most for multiplayer:

- **World origin**: where VRChat's world sits in the user's room, so shared things line up for
  everyone in the instance.
- **Multiplayer**: who is in the same VRChat instance, so PetPlay can find and trust them.

Both split the same way. The core keeps the general idea ("where the shared world is", "who is in
the same room"), and the VRChat mod supplies the VRChat-specific facts. A Resonite mod would later
supply the same facts from its own source, and nothing in the core would change.

## Mods need few new features

A mod's code already runs in its own actor and can create actors and send messages like any core
code. What a mod lacks is not ability but a clean **off switch**: when it stops, what it started or
changed has to go away. So far the mod handle did that with bookkeeping (`mod.createActor`,
recording which actors a mod touched, a `MODUNLOAD` per actor). Instead, a few general features
make the cleanup happen by itself, and they help the core as much as mods.

### 1. Telling contacts when an actor leaves

Every actor has an addressbook, and stageforge already has `ADDCONTACT` and `REMOVECONTACT`.
Built (stageforge `test/leave.test.ts`):

- **When the hub stops an actor, or sees its worker die**, it sends `REMOVECONTACT` for it to every
  local actor. The hub does not know who has whom in their addressbook, so it tells all of them;
  an actor that never had it ignores it.
- **For peers that go quiet**, a slow keepalive (`PostMan.keepalive`): a contact not heard from for
  5 minutes gets a `PING`. If it does not answer within 30 seconds, or the hub no longer routes it,
  it goes through the actor's own `REMOVECONTACT`. Any answer, even an error, counts as alive.
  This is also how remote peers find out.
- **Hooks**: `__CONTACTREMOVED__(id)` in the actor's handler table, and
  `PostMan.onContactRemoved(listener)` for code loaded into an actor, so either can react ("my
  world origin source left, reset").

This replaces undo messages. For example, `webxr` does not need the VRChat mod to tell it "stop
using my origin": the origin actor leaves its addressbook and `webxr` resets to room space.

### 2. Actors that stop with their creator (opt-in)

An actor can ask that the actors it creates stop when it stops: `PostMan.create(…, { owned: true })`,
or `postman.ownsCreated = true` for everything it creates. The mod's host actor sets the latter, so
stopping it stops everything the mod created, and the mod uses the plain `PostMan.create`. Owned
actors also stop if the owner's worker dies.

It is opt-in on purpose. PetPlay's own shutdown is ordered by `main`, and some actors expect to
close in a particular order or to stay alive across a restart of others. That stays as it is.

Hot reload keeps it: an actor reloaded in place keeps the actors it created.

### 3. Code inside another actor (exists)

Some things only exist inside one actor's worker: the r3f scene, a function to `patch`. A mod
reaches them with `loadInto` (today's handle). With feature 1, an actor that takes a mod's code adds
the mod's host to its addressbook and runs the mod's cleanups when the host leaves, so `MODUNLOAD`
and the touched-actor record are gone.

### 4. Hearing about SteamVR connecting and disconnecting

`main` keeps a list of actors that asked to be told when SteamVR connects or disconnects, and
messages each one. Disconnecting waits for each actor on the list to answer "done" (with a time
limit) before `main` closes the SteamVR connection, because nothing may use its pointers after
that. An actor that leaves (feature 1) drops off the list.

Built: `WATCHSTEAMVR` on `main` adds the sender to the list and answers the current state plus
`desktopControl`. On attach `main` sends `STEAMVR { attached: true, hmd, overlay }` (the `hmd`
actor and the IVROverlay pointer, which is null with OpenXR); on detach, before anything else, `STEAMVR { attached: false }`,
and waits up to 3 seconds for each watcher's answer before it stops its own actors and releases
SteamVR. A watcher that leaves its addressbook drops off the list.

### 5. Finding an actor by name (stopgap)

Actor ids already carry a name (`webxr@…`). Looking up a unique name directly in stageforge would
replace `main`'s hand-kept registry for this purpose. It is a stopgap where the core still uses a
mod's actor, such as the desktop view's VRChat camera controls; in the end those belong to the mod.

Built: `PostMan.find(name)` (stageforge `FIND`) returns the newest local actor with that name. The
agent REPL and `loadInto` fall back to it for names not in `main`'s registry, so `vrchatLink`
works in `/message` and `/health`.

## Part A: world origin

**Built (steps 3–5).** As proposed below, with these differences:
- The link (`vrchatLink`) creates the world origin actor (`origin`, `mods/system/vrc/worldOrigin.ts`) on
  `STEAMVR` attach, owned by the link, and stops it on detach before answering `main`. The mod's
  host never sees SteamVR.
- `webxr` takes `WORLDORIGIN` and puts the sender in its addressbook; when it leaves, `webxr`
  clears the origin and sends `SETWORLDORIGIN { standing: null }` to the render owner.
- Not done: the neutral `classes/worldOrigin.ts` split, and renaming `webxr`'s internal `vrc*`
  origin variables; both are cosmetic.
- Lab check: attach creates the origin actor; turning the mod off resets `webxr` to room space and
  on restores it from live VRChat OSC; a detach stops the origin actor and a reattach recreates it.

### Today

```mermaid
flowchart TB
  subgraph core["core"]
    main["main (supervisor)"]
    webxr["webxr (scene)"]
    desk["desktopView"]
    reg["main's actor registry<br/>(REPL, health)"]
    hmd["hmd (while SteamVR is connected)"]
  end
  subgraph vrcInCore["VRChat code still in core"]
    link["cameraOrigin = VRChat OSC link<br/>VRCOriginCamera.ts<br/>OSCQuery, avatar, origin samples, camera"]
    origin["origin<br/>VRCOrigin.ts<br/>(while SteamVR is connected)"]
  end
  VRChat(("VRChat"))

  main -- "creates at boot, ASSIGNWEBXR,<br/>STARTCAMERAORIGIN" --> link
  main -- "creates on SteamVR connect,<br/>INITOVROVERLAY, ASSIGNHMD,<br/>ASSIGNVRC, STARTORIGIN" --> origin
  main -- "cameraOriginTarget" --> desk
  main -- "cameraOrigin, origin" --> reg
  link <--> VRChat
  origin -- "origin samples,<br/>avatar height" --> link
  origin -- "head position" --> hmd
  origin -- "ORIGINUPDATE" --> webxr
  webxr -- "STICKS" --> origin
  desk -- "fly VRChat's camera" --> link
```

- **`cameraOrigin`** (`petplay/VRCOriginCamera.ts`) is really PetPlay's **VRChat OSC link**: the
  OSCQuery connection, avatar parameters and height, the world-origin samples VRChat sends over
  OSC, and the stream camera. It runs whether or not SteamVR is there.
- **`origin`** (`petplay/VRCOrigin.ts`) turns those samples and the head position into **VRChat's
  world origin in the room** and sends it to `webxr`, which places shared displays there. It draws
  an overlay, so it only exists while SteamVR is connected.

`main` creates both and hands their ids to everyone else. That is what has to change: once they
belong to the mod, `main` neither creates them nor knows their ids.

### Proposed

```mermaid
flowchart TB
  subgraph core["core"]
    main["main (supervisor)<br/>list: tell me about SteamVR"]
    webxr["webxr<br/>shared world position,<br/>room space if none"]
    desk["desktopView"]
    hmd["hmd"]
  end
  subgraph mod["mods/system/vrc (host actor owns what it creates)"]
    start["mod.ts"]
    link["oscLink.ts<br/>(was VRCOriginCamera)"]
    origin["worldOrigin.ts<br/>(was VRCOrigin)"]
  end
  VRChat(("VRChat"))

  start -- "creates" --> link
  start -- "asks to hear about SteamVR" --> main
  main -- "SteamVR connected / disconnecting" --> start
  start -- "on connect: creates" --> origin
  link <--> VRChat
  origin -- "origin samples,<br/>avatar height" --> link
  origin -- "head position" --> hmd
  origin -- "WORLDORIGIN" --> webxr
  webxr -- "STICKS" --> origin
  origin -. "leaves: REMOVECONTACT,<br/>webxr resets" .-> webxr
  desk -- "finds 'vrchatLink' by name<br/>(stopgap)" --> link
```

```mermaid
sequenceDiagram
  participant Main as main
  participant Mod as mods/system/vrc host
  participant Origin as worldOrigin
  participant Webxr as webxr
  Mod->>Main: tell me about SteamVR
  Note over Main: SteamVR connects
  Main->>Mod: connected {overlay, hmd}
  Mod->>Origin: create, start
  Origin->>Webxr: WORLDORIGIN (webxr adds it as a contact)
  Note over Main: SteamVR goes away
  Main->>Mod: disconnecting (waits for the answer)
  Mod->>Origin: stop
  Origin->>Webxr: REMOVECONTACT
  Webxr->>Webxr: back to room space
  Mod-->>Main: done
  Main->>Main: stop hmd, close SteamVR
```

### Edits

| Where | Change |
|---|---|
| stageforge | features 1 and 2: removal sent on stop and on crash, keepalive, `onContactRemoved`, opt-in ownership |
| `petplay/main.ts` | stops creating the link and the origin actor; drops `ASSIGNVRC`, `STARTCAMERAORIGIN`, `cameraOriginTarget` and their registry entries; keeps the SteamVR list (feature 4) and waits on it before closing SteamVR |
| `petplay/webxr.ts` | `ORIGINUPDATE` becomes `WORLDORIGIN`; on the sender's removal, reset to room space and tell the render owner |
| `petplay/overlayRenderOwner.ts` | `SETVRCORIGIN` becomes `SETWORLDORIGIN`, with a reset |
| `classes/vrcOriginTransform.ts` | the math and types move to a neutral `classes/worldOrigin.ts`; VRChat decoding goes to the mod |
| `petplay/VRCOriginCamera.ts` | moves to `mods/system/vrc/oscLink.ts`, named `vrchatLink` |
| `petplay/VRCOrigin.ts` | moves to `mods/system/vrc/worldOrigin.ts`; the mod gives it the link directly |
| `petplay/desktopView.ts` | finds `vrchatLink` by name; camera controls hide without it |
| `mods/system/vrc/mod.ts`, `oscPage.tsx` | create the link; on SteamVR connect create the origin actor; the page uses the new name |
| `petplay/modHost.ts`, `classes/mods/mod.ts` | host owns what it creates (feature 2); `createActor`, `MODUNLOAD` and the touched-actor record go |
| `tests/playtest/mods.ts` | VRChat mod off: the link is gone, the scene and desktop view keep running; on: back |

The world origin and SteamVR parts need a headset to verify. The link move and the mod-off
behaviour can be checked by playtest.

## Part B: multiplayer

**Built (step 6, first half): the room comes from the mod.** `mods/system/vrc/vrchatPresence.ts` reads
VRChat's log and sends `vrcPeers` `ROOM { platform: "vrchat", roomId, worldName, self, people }`
on every change, and again every 5 seconds so a reloaded `vrcPeers` catches up. `vrcPeers` no
longer reads the log; it keeps the source in its addressbook and forgets the room (leaves the
topic) when it leaves. The protocol is untouched: same topic derivation, same `v3` handshake, same
trust file, so nothing about compatibility changes yet. Tests and peer nodes start the presence
actor beside `vrcPeers` (`tests/peers/withPresence.ts`, `classes/peerNode.ts`).

Checked: the peer tests; a peer node from this build and one from the build before the split find,
verify and trust each other; stopping one side's presence makes it leave and the other drop it; in
the lab with real VRChat, the mod off clears the room and on rejoins the same topic hash.

**Built (step 6, second half): platform-neutral peers, `v4`.** `petplay/vrcPeers.ts` is now
`petplay/peers.ts`, actor `peers`. People are keyed `vrchat:usr_…` (`personId`) everywhere: the
handshake, `PeerInfo`, the trust store, display grants, the trust prompt and the probe. The
challenge is `petplay:peers:challenge:v4|actorId|personId|roomId|nonce|binding` with a `v2` room
preimage proof; `v3` is not answered (auto-update covers old builds, so there is no transition
window). The trust file (`vrc-trust.json`) is read as version 1 or 2 and saved as 2 with
`vrchat:` keys. The topic for a VRChat room is derived exactly as before (`roomTopic("vrchat", …)`
is `vrc-inst-…`); other platforms get `room-…` from their own domain string. Checked by the peer
tests (including a migration test and a topic test), and two peer nodes that trust each other and
pass `coop:verify` over a direct link.

Later (2026-12-11): the identity module moved to `classes/peerIdentity.ts`, the trust prompt to
`peerTrustPromptOverlay.tsx`/`peerTrustPromptStore.ts`, `VRCPEERSUPDATE` became `PEERSUPDATE`
and the peer tests moved to `tests/peers/`. The trust file keeps its name and place on disk.
The world-origin math is `classes/worldOrigin.ts`; the VRChat solver, codec, movement models and
log parser live in `mods/system/vrc/`.

When testing two builds against each other from a second checkout, link the main checkout's
`dist/` into it: without `dist/native/…/petplay-media` the node falls back to an older
`petplay-media` that has no TLS channel binding, and every handshake against a current build fails
with "invalid challenge signature".

### Today

`petplay/vrcPeers.ts` (~1400 lines) does two different jobs:

| Job | Specific to VRChat? |
|---|---|
| Reads VRChat's log to know which instance the user is in and who joins and leaves | yes |
| Uses the instance id to pick the network topic where peers meet (`vrcInstanceTopic`) | the meeting point comes from VRChat; finding peers on it does not |
| Identity keys, the handshake that proves who a peer is | no, but the handshake signs a `vrcUserId` |
| Trust store: "I trust this person's key" (`vrc-trust.json`, keyed by `usr_…`) | no, but keyed by VRChat ids |
| Sharing displays, peer patches, peer builds, probes, peer calls | no |

Other parts of the core use it: `webxr` (peer names), `displayShare` and `householdDesktops`
(grants to trusted peers), `remotePolicy`, the trust prompt (`peerTrustPromptOverlay.tsx`).

### Proposed

```mermaid
flowchart TB
  subgraph core["core"]
    peers["peers (was most of vrcPeers)<br/>identity, handshake, trust,<br/>sharing, patches, builds"]
    net["network discovery (topics)"]
    share["displayShare, householdDesktops,<br/>webxr peer names, trust prompt"]
  end
  subgraph mod["mods/system/vrc"]
    presence["vrchatPresence.ts<br/>reads VRChat's log"]
  end
  VRChat(("VRChat log"))

  VRChat --> presence
  presence -- "ROOM {platform: 'vrchat', roomId,<br/>people: [{id: 'usr_…', name}]}" --> peers
  peers -- "meet on a topic derived from<br/>platform + roomId" --> net
  peers --> share
  presence -. "leaves: REMOVECONTACT,<br/>peers forgets the room" .-> peers
```

- **The mod says who is in the room.** A small presence actor reads VRChat's log and sends `peers`
  the platform name, the room id (the instance) and the people in it with their platform ids.
  It sends again when someone joins or leaves.
- **The core does everything else.** `peers` derives the meeting topic from platform and room id,
  runs the handshake and trust as today, and offers sharing to trusted peers.
- **People are keyed by platform and id**, such as `vrchat:usr_…`, in the trust store and the
  handshake, instead of assuming VRChat.
- **VRChat mod off:** the presence actor leaves, `peers` forgets the room, and VRChat-based
  discovery stops. Household peers and anything not tied to a VRChat room keep working.

### Compatibility

Friends run different builds. Auto-update closes the gap quickly, but not instantly.

- **The handshake.** It signs `vrcUserId` under a versioned label (`petplay:vrc:challenge:v3`). The
  new one signs `platform:id` under a new version. For a while, a peer answers both, so old and new
  builds still trust each other.
- **The trust store** migrates once: `usr_…` entries become `vrchat:usr_…`.
- **The meeting topic** must stay the same for VRChat rooms, or old and new builds will not find
  each other. `platform + roomId` for VRChat should derive the same topic as today's
  `vrcInstanceTopic`.

### Edits

| Where | Change |
|---|---|
| `petplay/vrcPeers.ts` | becomes `petplay/peers.ts`; the log watcher and instance handling leave; takes `ROOM` |
| `classes/vrc/logParser.ts` | moves to the mod |
| `classes/peerIdentity.ts` | handshake and trust keyed by `platform:id`; old handshake still answered; trust store migration; topic derivation unchanged for VRChat |
| `mods/system/vrc/vrchatPresence.ts` (new) | reads the log, sends `ROOM` |
| `webxr.ts`, `displayShare.ts`, `householdDesktops.ts`, `remotePolicy.ts`, `peerTrustPromptOverlay.tsx`, `peerTrustPromptStore.ts` | talk to `peers`; names and ids come with their platform |
| `classes/peerNode.ts`, peer playtests | the test node sends `ROOM` itself instead of a fake VRChat log |

This part can be tested without a headset: two peer nodes (`deno task coop:verify`) that get their
room from a fake presence source.

## Not in this step

- The desktop view's VRChat camera controls: they look the link up by name for now.
- VRChat-specific code still inside `webxr` (camera debug view, about 245 mentions of VRChat).
- VRChat depth and lighting (`classes/vrchatDepth/`).
- Turning the settings-page helper into "load this wherever the settings window is drawn".

## Order

```mermaid
flowchart TD
  A["1. stageforge: removal on stop and crash,<br/>keepalive, onContactRemoved, opt-in ownership"] --> B
  B["2. mod host owns its actors;<br/>createActor and MODUNLOAD go"] --> C
  C["3. move the OSC link to the mod"] --> D
  D["4. SteamVR list in main; neutral world origin in webxr"] --> E
  E["5. move VRCOrigin to the mod"]
  B --> F["6. split vrcPeers: core peers + VRChat presence,<br/>compatible handshake and topic"]
```

Steps 1–3 and 6 can be tested by playtest and peer nodes. Steps 4–5 change how SteamVR connects
and disconnects and need a headset; do them with PetPlay stopped and test in VR after.

## Open

- **Keepalive timing**: 5 minutes quiet and 30 seconds to answer for now. Contacts in the same
  process are not pinged (`pingLocal`, off by default): the hub already reports their stops, and a
  worker stuck for 30 seconds (a long GC pause) would otherwise be dropped.
- **How long the disconnect waits** for actors on the SteamVR list.
- **Mod off means no VRChat at all**: no OSC, no shared world position, no VRChat-based peer
  discovery. The mod's description on the Mods page says so (2026-12-11).
- **How long the old handshake is answered** after the new one ships.
